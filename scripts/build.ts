import { cp, rm } from "node:fs/promises";

await rm("dist", { recursive: true, force: true });
const child = Bun.spawn(["tsc", "-p", "tsconfig.build.json"], {
  stdout: "inherit",
  stderr: "inherit",
});
const code = await child.exited;
if (code !== 0) throw new Error(`tsc exited with code ${code}`);
await cp("src/provider/package.json", "dist/provider/package.json");
const providerPackage = {
  name: "opencode-devin-provider",
  private: true,
  type: "module",
  main: "./index.js",
};
await Bun.write("dist/provider/package.json", `${JSON.stringify(providerPackage, null, 2)}\n`);
console.log("Built dist/ with type declarations");
