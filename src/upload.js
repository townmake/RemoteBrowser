const MAX_UPLOAD = 40 * 1024 * 1024;

export async function readRequestBuffer(req, maxBytes = MAX_UPLOAD) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("文件过大（上限 40 MB）");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function parseMultipartForm(buffer, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || "");
  if (!m) throw new Error("请用表单上传文件");
  const boundary = (m[1] || m[2]).trim();
  const delim = Buffer.from(`--${boundary}`);
  const fields = {};
  const files = [];
  let offset = indexOf(buffer, delim, 0);
  while (offset >= 0) {
    offset += delim.length;
    if (buffer[offset] === 45 && buffer[offset + 1] === 45) break;
    if (buffer[offset] === 13 && buffer[offset + 1] === 10) offset += 2;
    const headerEnd = indexOf(buffer, Buffer.from("\r\n\r\n"), offset);
    if (headerEnd < 0) break;
    const header = buffer.subarray(offset, headerEnd).toString("utf8");
    const next = indexOf(buffer, Buffer.from(`\r\n--${boundary}`), headerEnd + 4);
    const data = Buffer.from(buffer.subarray(headerEnd + 4, next < 0 ? buffer.length : next));
    const nameMatch = /name="([^"]+)"/.exec(header);
    const filenameMatch = /filename\*=UTF-8''([^;\r\n]+)|filename="([^"]*)"|filename=([^;\r\n]+)/i.exec(header);
    const name = nameMatch ? nameMatch[1] : "";
    if (filenameMatch) {
      let filename = decodeURIComponent((filenameMatch[1] || filenameMatch[2] || filenameMatch[3] || "").trim());
      filename = filename.replace(/[/\\]/g, "").replace(/^\.+/, "") || "file";
      if (data.length) files.push({ field: name, filename, data });
    } else if (name) {
      fields[name] = data.toString("utf8");
    }
    offset = next;
  }
  return { fields, files };
}

export function parseMultipartFile(buffer, contentType) {
  const { files } = parseMultipartForm(buffer, contentType);
  if (!files.length) throw new Error("请用表单上传 zip 文件");
  return { filename: files[0].filename, data: files[0].data };
}

function indexOf(haystack, needle, from) {
  return haystack.indexOf(needle, from);
}
