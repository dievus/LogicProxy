/* LogicProxy - OpenAPI / Swagger parser.
 * Classic script. Attaches to globalThis.LH.
 *
 * Turns a v2 or v3 JSON spec into concrete requests that can be replayed or
 * probed. No external dependencies.
 */
(function () {
  "use strict";
  const LH = (globalThis.LH = globalThis.LH || {});
  const METHODS = ["get", "post", "put", "patch", "delete", "head", "options"];

  function resolve(url, base) {
    try { return new URL(url, base).href; } catch (e) { return url; }
  }

  function originOf(url) {
    try { return new URL(url).origin; } catch (e) { return ""; }
  }

  function deref(schema, spec, depth) {
    if (!schema || depth > 8) return {};
    if (schema.$ref && typeof schema.$ref === "string") {
      const parts = schema.$ref.replace(/^#\//, "").split("/");
      let cur = spec;
      for (let i = 0; i < parts.length; i++) {
        const p = parts[i].replace(/~1/g, "/").replace(/~0/g, "~");
        cur = cur && cur[p];
      }
      return deref(cur || {}, spec, depth + 1);
    }
    return schema;
  }

  function valueFor(key, type, format) {
    const k = String(key || "").toLowerCase();
    if (format === "uuid") return "00000000-0000-4000-8000-000000000000";
    if (format === "date") return "2026-01-01";
    if (format === "date-time") return "2026-01-01T00:00:00Z";
    if (format === "email" || /email/.test(k)) return "test@example.com";
    if (/price|amount|total|cost|fee|discount|balance/.test(k)) return 10;
    if (/qty|quantity|count|units/.test(k)) return 1;
    if (/(^id$|id$|uuid|guid|^ref$)/.test(k)) return 1;
    if (/code|tracking|invoice|order/.test(k)) return "CODE-1001";
    if (/name|title|label|username/.test(k)) return "test";
    if (type === "integer") return 1;
    if (type === "number") return 1;
    if (type === "boolean") return false;
    if (type === "array") return [];
    return "string";
  }

  function example(schema, key, spec, depth) {
    schema = deref(schema, spec, depth);
    if (schema == null) return valueFor(key, "string");
    if (Array.isArray(schema)) schema = schema[0] || {};
    if (schema.example !== undefined) return schema.example;
    if (schema.default !== undefined) return schema.default;
    if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
    if (schema.allOf) {
      const out = {};
      schema.allOf.forEach(function (s) {
        const v = example(s, key, spec, depth + 1);
        if (v && typeof v === "object" && !Array.isArray(v)) Object.assign(out, v);
      });
      if (Object.keys(out).length) return out;
    }
    const choice = (schema.oneOf && schema.oneOf[0]) || (schema.anyOf && schema.anyOf[0]);
    if (choice) return example(choice, key, spec, depth + 1);
    const type = schema.type || (schema.properties ? "object" : (schema.items ? "array" : "string"));
    if (depth > 6) return null;
    if (type === "object") {
      const out = {};
      const props = schema.properties || {};
      Object.keys(props).forEach(function (k) { out[k] = example(props[k], k, spec, depth + 1); });
      return out;
    }
    if (type === "array") return [example(schema.items || {}, key, spec, depth + 1)];
    return valueFor(key, type, schema.format);
  }

  function parameterValue(p, spec) {
    if (p.example !== undefined) return p.example;
    if (p.default !== undefined) return p.default;
    if (Array.isArray(p.enum) && p.enum.length) return p.enum[0];
    const schema = deref(p.schema || p, spec, 0);
    if (schema.example !== undefined) return schema.example;
    if (schema.default !== undefined) return schema.default;
    if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
    return valueFor(p.name, schema.type || p.type, schema.format || p.format);
  }

  function baseUrl(spec, specUrl) {
    if (spec.openapi) {
      const s = (spec.servers && spec.servers[0]) || {};
      let u = s.url || "";
      if (s.variables) {
        Object.keys(s.variables).forEach(function (k) {
          const v = s.variables[k] || {};
          u = u.split("{" + k + "}").join(v.default != null ? v.default : "");
        });
      }
      if (u) return resolve(u, specUrl).replace(/\/$/, "");
    }
    if (spec.swagger) {
      const scheme = (spec.schemes && spec.schemes[0]) || (/^https:/i.test(specUrl) ? "https" : "http");
      let host = spec.host || "";
      if (!host) { try { host = new URL(specUrl).host; } catch (e) { host = ""; } }
      return (scheme + "://" + host + (spec.basePath || "")).replace(/\/$/, "");
    }
    return originOf(specUrl).replace(/\/$/, "");
  }

  function operationRequest(method, path, op, pathItem, spec, specUrl) {
    const base = baseUrl(spec, specUrl);
    const params = (pathItem.parameters || []).concat(op.parameters || []).map(function (p) {
      return deref(p, spec, 0);
    });
    const headers = [];
    const query = [];
    let urlPath = path;

    params.forEach(function (p) {
      if (!p || !p.name) return;
      const hasExample = p.example !== undefined || p.default !== undefined ||
        (Array.isArray(p.enum) && p.enum.length) ||
        (p.schema && (p.schema.example !== undefined || p.schema.default !== undefined));
      if (p.in === "path") {
        urlPath = urlPath.split("{" + p.name + "}").join(encodeURIComponent(String(parameterValue(p, spec))));
      } else if (p.in === "query") {
        query.push(encodeURIComponent(p.name) + "=" + encodeURIComponent(String(parameterValue(p, spec))));
      } else if (p.in === "header" && hasExample && !/^(authorization|cookie|content-length)$/i.test(p.name)) {
        headers.push([p.name, String(parameterValue(p, spec))]);
      }
    });

    let body = null;
    let contentType = "";

    if (spec.swagger === "2.0") {
      const bodyParam = params.filter(function (p) { return p.in === "body"; })[0];
      if (bodyParam && bodyParam.schema) {
        body = JSON.stringify(example(bodyParam.schema, "body", spec, 0));
        contentType = "application/json";
      } else {
        const form = params.filter(function (p) { return p.in === "formData"; });
        if (form.length) {
          const q = new URLSearchParams();
          form.forEach(function (p) { q.append(p.name, String(parameterValue(p, spec))); });
          body = q.toString();
          contentType = "application/x-www-form-urlencoded";
        }
      }
    } else if (op.requestBody) {
      const rb = deref(op.requestBody, spec, 0);
      const content = rb.content || {};
      const contentTypeKey = content["application/json"] ? "application/json"
        : (content["application/x-www-form-urlencoded"] ? "application/x-www-form-urlencoded"
          : Object.keys(content)[0]);
      const media = contentTypeKey ? content[contentTypeKey] : null;
      if (media && media.schema) {
        const value = example(media.schema, "body", spec, 0);
        if (contentTypeKey === "application/x-www-form-urlencoded" && value && typeof value === "object") {
          const q = new URLSearchParams();
          Object.keys(value).forEach(function (k) { q.append(k, String(value[k])); });
          body = q.toString();
        } else {
          body = JSON.stringify(value);
        }
        contentType = contentTypeKey || "application/json";
      }
    }

    let url = base + (urlPath.charAt(0) === "/" ? "" : "/") + urlPath;
    if (query.length) url += (url.indexOf("?") === -1 ? "?" : "&") + query.join("&");
    if (contentType) headers.push(["Content-Type", contentType]);

    return {
      method: method.toUpperCase(),
      url: url,
      headers: headers,
      body: body,
      contentType: contentType,
      path: path,
      operationId: op.operationId || "",
      summary: op.summary || op.description || "",
      tags: op.tags || []
    };
  }

  function parse(spec, specUrl) {
    if (!spec || typeof spec !== "object" || !spec.paths) {
      throw new Error("Not an OpenAPI/Swagger document.");
    }
    const operations = [];
    Object.keys(spec.paths).forEach(function (path) {
      const item = spec.paths[path];
      if (!item || typeof item !== "object") return;
      METHODS.forEach(function (m) {
        const op = item[m];
        if (!op || op.deprecated) return;
        try {
          operations.push(operationRequest(m, path, op, item, spec, specUrl));
        } catch (e) { /* skip malformed operation */ }
      });
    });
    return {
      title: (spec.info && spec.info.title) || "API",
      version: (spec.info && spec.info.version) || "",
      base: baseUrl(spec, specUrl),
      operations: operations
    };
  }

  LH.OpenAPI = {
    parse: parse,
    example: example,
    baseUrl: baseUrl
  };
})();
