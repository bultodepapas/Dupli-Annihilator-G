import { constants, copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const formats = {
  windows: { directory: "nsis", suffix: "-setup.exe" },
  darwin: { directory: "macos", suffix: ".app.tar.gz" },
  linux: { directory: "appimage", suffix: ".AppImage" },
};

function matching(directory, suffix) {
  return readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith(suffix))
    .map(entry => join(directory, entry.name));
}

function single(directory, suffix) {
  const files = matching(directory, suffix);
  if (files.length !== 1 || statSync(files[0]).size === 0) {
    throw Error(`Expected one nonempty ${suffix} artifact in ${directory}, found ${files.length}`);
  }
  return files[0];
}

function stageFile(source, directory, name) {
  copyFileSync(source, join(directory, name), constants.COPYFILE_EXCL);
}

export function stage(bundle, destination, platform) {
  if (!/^(linux|windows|darwin)-(x86_64|aarch64)$/.test(platform)) throw Error(`Unexpected platform ${platform}`);
  const os = platform.split("-")[0];
  const { directory, suffix } = formats[os];
  const artifact = single(join(bundle, directory), suffix);
  const filename = basename(artifact).replace(/[^a-zA-Z0-9_.-]/g, "-");
  const asset = platform + "-" + filename;
  const signature = readFileSync(artifact + ".sig", "utf8").trim();
  if (!signature) throw Error(`Empty signature for ${artifact}`);
  mkdirSync(destination, { recursive: true });
  stageFile(artifact, destination, asset);
  stageFile(artifact + ".sig", destination, asset + ".sig");
  if (os === "darwin") {
    const dmg = single(join(bundle, "dmg"), ".dmg");
    stageFile(dmg, destination, platform + "-" + basename(dmg).replace(/[^a-zA-Z0-9_.-]/g, "-"));
  }
  if (os === "linux") {
    for (const kind of ["deb", "rpm"]) {
      const pkg = single(join(bundle, kind), "." + kind);
      stageFile(pkg, destination, platform + "-" + basename(pkg).replace(/[^a-zA-Z0-9_.-]/g, "-"));
    }
  }
  writeFileSync(join(destination, "platform.json"), JSON.stringify({ platform, asset }), { flag: "wx" });
}

export function aggregate(input, destination, repository, tag) {
  if (!/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag)) throw Error("Invalid release tag");
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw Error("Invalid repository");
  const platforms = {};
  const assets = [];
  for (const entry of readdirSync(input, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(input, entry.name);
    const { platform, asset } = JSON.parse(readFileSync(join(dir, "platform.json"), "utf8"));
    const os = platform.split("-")[0];
    if (!Object.hasOwn(formats, os) || !/^(linux|windows|darwin)-(aarch64|x86_64)$/.test(platform) ||
        !asset.startsWith(platform + "-") || !/^[\w.-]+$/.test(asset) || !asset.endsWith(formats[os].suffix) ||
        Object.hasOwn(platforms, platform)) throw Error(`Invalid or duplicate platform entry: ${platform}`);
    const signature = readFileSync(join(dir, asset + ".sig"), "utf8").trim();
    if (!signature || statSync(join(dir, asset)).size === 0) throw Error(`Incomplete updater for ${platform}`);
    platforms[platform] = { signature, url: `https://github.com/${repository}/releases/download/${tag}/${asset}` };
    for (const file of readdirSync(dir)) if (file !== "platform.json") assets.push(join(dir, file));
  }
  for (const os of Object.keys(formats)) {
    if (!Object.keys(platforms).some(key => key.startsWith(os + "-"))) throw Error(`Missing platform ${os}`);
  }
  mkdirSync(destination, { recursive: true });
  for (const file of assets) stageFile(file, destination, basename(file));
  writeFileSync(join(destination, "latest.json"), JSON.stringify({
    version: tag.slice(1), pub_date: new Date().toISOString(), platforms,
  }, null, 2) + "\n", { flag: "wx" });
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [operation, ...args] = process.argv.slice(2);
  if (operation === "stage") stage(...args);
  else if (operation === "aggregate") aggregate(...args);
  else throw Error("Expected stage or aggregate");
}
