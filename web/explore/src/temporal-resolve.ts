import {
  HalfFloatType, Matrix4, RenderTarget, Vector2, type PerspectiveCamera, type TextureNode, type WebGPURenderer,
} from "three/webgpu";
import { Fn, float, ivec2, max, min, mix, rtt, screenUV, smoothstep, texture, uniform, vec2, vec4 } from "three/tsl";

// At 1440p -> 2160p the output centres fall at -1/6, +/-3/6 and 1/6
// from the nearest input centre. Visit every combination once per cycle.
const PHASES = [[1, 1], [-1, -1], [3, -3], [-1, 1], [1, 3], [-3, -1], [-1, -3], [3, 1], [1, -1]];

/** Keep 1440p and smaller native. Above that, never reconstruct more than 1.5x per axis. */
export function highSceneScale(width: number, height: number) {
  const pixels = width * height;
  return pixels <= 4_000_000 ? 1 : Math.max(2 / 3, Math.sqrt(2560 * 1440 / pixels));
}

export function temporalResolve(renderer: WebGPURenderer, camera: PerspectiveCamera, color: TextureNode, depth: TextureNode) {
  let history = new RenderTarget(1, 1, { type: HalfFloatType, depthBuffer: false });
  const prev = texture(history.texture);
  const prevView = new Matrix4();
  const projection = new Matrix4();
  const dimensions = uniform(new Vector2());
  const clipToPrev = uniform(new Matrix4());
  const offset = uniform(new Vector2());
  const valid = uniform(0);
  let phase = 0;

  const resolve = Fn(() => {
    const size = dimensions;
    const p = screenUV.mul(size).sub(offset).sub(0.5);
    const i = p.floor();
    const f = p.sub(i);
    const tap = (x: number, y: number) => color.load(ivec2(i.add(vec2(x, y)).clamp(vec2(0), size.sub(1)))).rgb;
    const a = tap(0, 0), b = tap(1, 0), c = tap(0, 1), d = tap(1, 1);
    const lo = min(min(a, b), min(c, d));
    const hi = max(max(a, b), max(c, d));
    const nearest = f.round();
    const centre = mix(mix(a, b, nearest.x), mix(c, d, nearest.x), nearest.y);
    const linear = mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
    const delta = f.sub(nearest);
    const distanceSq = delta.dot(delta);
    const confidence = distanceSq.mul(-30).exp();
    const current = mix(linear, centre, smoothstep(0.02, 0.29, distanceSq).oneMinus());

    // Reproject with the unjittered matrices. The handheld overlay is composited
    // afterwards; instanced vegetation needs no previous-instance vertex buffers.
    const z = depth.sample(screenUV.sub(offset.div(size))).r;
    const pos = clipToPrev.mul(vec4(screenUV.mul(vec2(2, -2)).add(vec2(-1, 1)), z, 1));
    const previous = pos.xyz.div(pos.w.max(1e-5));
    const uv = previous.xy.mul(vec2(0.5, -0.5)).add(0.5);
    const old = prev.sample(uv);
    const movement = uv.sub(screenUV).mul(size).length();
    const inBounds = uv.greaterThanEqual(0).all().and(uv.lessThanEqual(1).all()).and(pos.w.greaterThan(0));
    // Storing 1-z leaves enough half-float precision to reject newly exposed
    // surfaces even across the lake. At rest keep subpixel edges between taps.
    const motion = smoothstep(0, 1, movement);
    const depthError = old.a.sub(previous.z.oneMinus()).abs().div(old.a.max(0.00001));
    const reject = smoothstep(0.025, 0.18, depthError).mul(motion);
    const useHistory = float(inBounds).mul(valid).mul(reject.oneMinus());
    const tolerance = hi.sub(lo).mul(mix(0.45, 0.03, motion)).add(0.004);
    const clipped = old.rgb.clamp(lo.sub(tolerance), hi.add(tolerance));
    const weight = confidence.mul(0.91).add(0.012).add(motion.mul(0.24)).min(1);
    return vec4(mix(current, clipped, weight.oneMinus().mul(useHistory)), z.oneMinus());
  });
  const target = rtt(resolve(), null, null, { depthBuffer: false });
  const pixel = uniform(new Vector2());
  // Bounded local contrast in linear light, outside the feedback loop.
  const xStep = vec2(pixel.x, 0), yStep = vec2(0, pixel.y);
  const avg = target.sample(screenUV.add(xStep)).rgb.add(target.sample(screenUV.sub(xStep)).rgb)
    .add(target.sample(screenUV.add(yStep)).rgb).add(target.sample(screenUV.sub(yStep)).rgb).mul(0.25);
  const detail = target.rgb.sub(avg).mul(0.52);
  const limit = target.rgb.mul(0.22);

  return {
    color: target.rgb.add(detail.clamp(limit.negate(), limit)),
    render(scale: number, draw: () => void) {
      const { width, height } = renderer.domElement;
      if (history.width !== width || history.height !== height) {
        history.setSize(width, height);
        renderer.initRenderTarget(history);
        pixel.value.set(1.3 / width, 1.3 / height);
        valid.value = 0;
      }
      // Three switches the camera's clip space on the first render. Save the
      // WebGPU projection, not the initial WebGL projection, for restoration.
      if (camera.coordinateSystem !== renderer.coordinateSystem) {
        camera.coordinateSystem = renderer.coordinateSystem;
        camera.updateProjectionMatrix();
      }
      camera.updateMatrixWorld();
      projection.copy(camera.projectionMatrix);
      dimensions.value.set(Math.floor(width * scale), Math.floor(height * scale));
      clipToPrev.value.copy(prevView).multiply(camera.matrixWorld).multiply(camera.projectionMatrixInverse);
      const [x, y] = PHASES[phase];
      phase = (phase + 1) % PHASES.length;
      offset.value.set(x / 6, y / 6);
      const e = camera.projectionMatrix.elements;
      e[8] += 2 * offset.value.x / dimensions.value.x;
      e[9] -= 2 * offset.value.y / dimensions.value.y;
      camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
      try {
        draw();
        // Keep the completed texture as history instead of copying 63 MiB per UHD frame.
        const resolved = target.renderTarget!;
        target.renderTarget = history;
        history = resolved;
        prev.value = resolved.texture;
        prevView.multiplyMatrices(projection, camera.matrixWorldInverse);
        valid.value = 1;
      } finally {
        camera.projectionMatrix.copy(projection);
        camera.projectionMatrixInverse.copy(projection).invert();
      }
    },
    dispose() {
      history.dispose();
      target.dispose();
    },
  };
}
