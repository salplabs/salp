import init, {
  dispatch,
  initializeBedrockData,
  protocolInfo,
  registerProjectRoot,
  unregisterProjectRoot,
} from "../../packages/salp-wasm/generated/workspace/salp_wasm_workspace.js";
import { decodeFrame, encodeFrame } from "../../packages/salp-wasm/generated/frame.js";
import bedrockDataUrl from "../../packages/salp-wasm/generated/data/bedrock-data.js";

async function request(domain, request) {
  return decodeFrame(await dispatch(encodeFrame({ domain, request }))).response;
}

const ready = (async () => {
  await init();
  const response = await fetch(bedrockDataUrl);
  if (!response.ok) throw new Error(`Cannot load Bedrock data: ${response.status}`);
  initializeBedrockData(new Uint8Array(await response.arrayBuffer()));
  return protocolInfo();
})();

async function buildProject(root) {
  const path = "example-project";
  let sessionId;
  try {
    const info = await ready;
    registerProjectRoot(path, root);
    ({ sessionId } = await request("build", {
      type: "openSession", path, options: { mode: "production", strict: true },
    }));
    const stats = await request("build", { type: "buildSession", sessionId });
    return { info, stats };
  } finally {
    try {
      if (sessionId) await request("build", { type: "disposeSession", sessionId });
    } finally {
      unregisterProjectRoot(path);
    }
  }
}

self.onmessage = async ({ data: { root } }) => {
  try {
    self.postMessage(await buildProject(root));
  } catch (error) {
    self.postMessage({ error: error?.message ?? String(error) });
  }
};
