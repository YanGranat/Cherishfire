const fs = require("node:fs");
const { createRequire } = require("node:module");
const path = require("node:path");

// Expo SDK 54 still uses the pre-v8 streaming API to read its template.
const expoRequire = createRequire(require.resolve("expo/package.json"));
const cliManifest = expoRequire.resolve("@expo/cli/package.json");
const cliRequire = createRequire(cliManifest);
if (cliRequire("tar/package.json").version.split(".")[0] !== "8") {
  throw new Error("Review the Expo template extraction adapter after upgrading tar.");
}

const file = path.join(path.dirname(cliManifest), "build/src/utils/npm.js");
const original = `    const transformStream = new (_stream()).PassThrough();
    transformStream.on('data', (chunk)=>{
        hash.update(chunk);
    });
    await pipeline(stream, transformStream, (0, _tar().extract)({`;
const replacement = `    const input = (async function* () {
        for await (const chunk of stream) {
            hash.update(chunk);
            yield chunk;
        }
    })();
    await (0, _tar().extract)({
        input,`;
const before = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
if (!before.includes(replacement)) {
  const after = before.replace(original, replacement)
    .replace("    }, fileList));", "    }, fileList);");
  if (!before.includes(original) || !before.includes("    }, fileList));")) {
    throw new Error("Review the Expo template extraction adapter after upgrading Expo.");
  }
  fs.writeFileSync(file, after);
}
