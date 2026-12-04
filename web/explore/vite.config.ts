import { defineConfig } from "vite";
import { worldContent } from "./scripts/world-content.mjs";

export default defineConfig({
  base: "./",
  plugins: [worldContent()],
  server: {
    warmup: { clientFiles: ["./src/main.ts", "./src/*.ts"] },
  },
  optimizeDeps: {
    include: [
      "three",
      "three/webgpu",
      "three/tsl",
      "three/addons/loaders/GLTFLoader.js",
      "three/addons/loaders/KTX2Loader.js",
      "three/addons/libs/meshopt_decoder.module.js",
      "three/addons/csm/CSMShadowNode.js",
      "three/addons/tsl/display/GTAONode.js",
      "three/addons/tsl/display/BloomNode.js",
    ],
  },
  build: { target: "es2022", chunkSizeWarningLimit: 1500 },
});
