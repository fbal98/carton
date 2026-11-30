import {
  ShaderMount,
  meshGradientFragmentShader,
  wavesFragmentShader,
  neuroNoiseFragmentShader,
  getShaderColorFromString,
} from "@paper-design/shaders";
const shaders = {
  mesh: meshGradientFragmentShader,
  waves: wavesFragmentShader,
  neuro: neuroNoiseFragmentShader,
};
export function mount(root, animate = true) {
  const mounts = [];
  const selector = "[data-carton-shader]";
  const targets = [
    ...(root.matches?.(selector) ? [root] : []),
    ...root.querySelectorAll(selector),
  ];
  for (const el of targets) {
    const kind = el.getAttribute("data-carton-shader"),
      frag = shaders[kind];
    if (!frag) continue;
    const style = el.ownerDocument.defaultView.getComputedStyle(el);
    const option = (key, fallback) =>
      style.getPropertyValue("--carton-" + key).trim() || fallback;
    const colors = [
      option("color-a", "#273691"),
      option("color-b", "#8ccddf"),
      option("color-c", "#faaf83"),
    ].map((v) => getShaderColorFromString(v));
    const uniforms = {
      u_originX: 0.5,
      u_originY: 0.5,
      u_offsetX: 0,
      u_offsetY: 0,
      u_worldWidth: 0,
      u_worldHeight: 0,
      u_fit: 1,
      u_scale: Number(option("scale", 1)),
      u_rotation: 0,
    };
    if (kind === "mesh")
      Object.assign(uniforms, {
        u_colors: colors,
        u_colorsCount: 3,
        u_swirl: 0.7,
        u_distortion: 0.8,
        u_grainMixer: 0,
        u_grainOverlay: 0.04,
      });
    if (kind === "neuro")
      Object.assign(uniforms, {
        u_colorFront: colors[0],
        u_colorMid: colors[1],
        u_colorBack: colors[2],
        u_brightness: 0.5,
        u_contrast: 0.4,
      });
    if (kind === "waves")
      Object.assign(uniforms, {
        u_colorFront: colors[0],
        u_colorBack: colors[1],
        u_shape: 0,
        u_frequency: 0.65,
        u_amplitude: 0.7,
        u_spacing: 0.4,
        u_proportion: 0.5,
        u_softness: 0.02,
      });
    const host = el.ownerDocument.createElement("div");
    host.style.cssText =
      "position:absolute;inset:0;z-index:-1;pointer-events:none;border-radius:inherit;overflow:hidden";
    el.style.isolation = "isolate";
    if (style.position === "static") el.style.position = "relative";
    el.prepend(host);
    const speed = Number(option("speed", 0.35));
    try {
      const shader = new ShaderMount(
        host,
        frag,
        uniforms,
        { preserveDrawingBuffer: true },
        animate ? speed : 0,
        0,
        1,
      );
      mounts.push({ shader, speed });
    } catch (err) {
      host.remove();
      throw new Error("Shader rendering requires WebGL 2: " + err.message);
    }
  }
  return {
    at(ms) {
      for (const { shader, speed } of mounts) shader.setFrame(ms * speed);
    },
    dispose() {
      for (const { shader } of mounts) shader.dispose();
    },
  };
}
