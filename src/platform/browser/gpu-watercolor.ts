import type { PaintRect, PaintTile, StrokePatch } from '../../types/watercolor';
import { compileShader, linkProgram } from './gpu-compositor';
import { LIQUIFY_VERTEX_SHADER } from './gpu-liquify';

interface Identity { strokeId: number; previewRev: number; docRev: number }
type Request = Identity & { tiles: PaintTile[] };
type TextureTile = PaintRect & { texture: WebGLTexture };
type Reply = Identity & { ok: true; textures?: TextureTile[]; patch?: StrokePatch };
export interface WatercolorSession {
  render(request: Request): Reply | null | Promise<Reply | null>;
  dispose(): void;
}

const header = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D ink, inputs;
uniform int radius;
out vec4 result;
`;

const mixShader = header + `
uniform sampler2D contributions;
vec4 entry(int i) {
  int width = textureSize(contributions, 0).x;
  return texelFetch(contributions, ivec2(i % width, i / width), 0);
}
vec3 reflectance(vec3 c) {
  c /= 255.;
  return max(vec3(.002), mix(pow((c+.055)/1.055, vec3(2.4)), c/12.92, lessThanEqual(c, vec3(.04045))));
}
vec2 pigment(vec3 c) {
  float v = max(c.r, max(c.g, c.b));
  float d = v - min(c.r, min(c.g, c.b));
  if (v < 51. || d < .35*v) return vec2(0.);
  float h = 60.*(v == c.r ? (c.g-c.b)/d : v == c.g ? (c.b-c.r)/d + 2. : (c.r-c.g)/d + 4.);
  return vec2(h >= 190. && h <= 260. ? 1. : h >= 40. && h <= 75. ? -1. : 0., d/v);
}
vec3 watercolorPigment(vec3 f, vec3 b, float w) {
  if (w <= 0.) return b;
  if (w >= 1. || all(equal(f,b))) return f;
  vec3 c = pow(reflectance(f), vec3(w))*pow(reflectance(b), vec3(1.-w));
  vec2 a = pigment(f), z = pigment(b);
  if (a.x*z.x < 0.) {
    float lift = 4.*w*(1.-w)*.45*min(a.y,z.y);
    c = clamp(vec3(c.r*(1.-lift*.35), c.g+lift, c.b*(1.-lift*.25)),0.,1.);
  }
  vec3 srgb = mix(1.055*pow(c,vec3(1./2.4))-.055,12.92*c,lessThanEqual(c,vec3(.0031308)));
  return floor(srgb*255.+.5);
}
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec4 info = texelFetch(inputs,p,0);
  result = texelFetch(ink,p+radius,0);
  vec3 sum = vec3(0.);
  float total = 0.;
  for(int k=0;k<int(info.w);k++) {
    int i = int(info.z)+2*k;
    vec4 f = entry(i), b = entry(i+1);
    sum += watercolorPigment(f.rgb,b.rgb,f.a)*b.a;
    total += b.a;
  }
  if(total > 0.) result.rgb = roundEven(sum/total)/255.;
}`;

const edgeShader = header + `
uniform sampler2D mixedInk, destination;
uniform vec2 strengths;
void main() {
  ivec2 p = ivec2(gl_FragCoord.xy);
  vec2 info = texelFetch(inputs,p,0).xy;
  vec4 dst = texelFetch(destination,p,0);
  if (info.x <= 0. || info.y <= 0.) { result = dst; return; }
  vec4 src = roundEven(texelFetch(mixedInk,p,0)*255.);
  int a = int(src.a), low = a;
  for (int y=-radius; y<=radius && low>0; y++) {
    for (int x=-radius; x<=radius; x++) {
      if(x*x+y*y > radius*radius) continue;
      low = min(low, int(roundEven(texelFetch(ink,p+radius+ivec2(x,y),0).a*255.)));
    }
  }
  if(a-low >= 3) {
    float e = float(a-low)/255.;
    src.rgb = floor(src.rgb*(1.-strengths.x*e)+.5);
    float boosted = min(255.,floor(src.a+255.*strengths.y*e+.5));
    if(boosted != src.a) info.x = boosted/255.;
  }
  float sa = info.x*info.y;
  float kept = dst.a*(1.-sa);
  result = vec4((src.rgb/255.*sa+dst.rgb*kept)/(sa+kept),sa+kept);
}`;

// Bind only private FBOs and a private VAO. Texture row zero is document row zero.
function borrowed<T>(gl: WebGL2RenderingContext, render: () => T): T {
  const get = (key: number) => gl.getParameter(key);
  const active = get(gl.ACTIVE_TEXTURE);
  const viewport = get(gl.VIEWPORT);
  const program = get(gl.CURRENT_PROGRAM);
  const framebuffer = get(gl.DRAW_FRAMEBUFFER_BINDING);
  const vao = get(gl.VERTEX_ARRAY_BINDING);
  const unpack = get(gl.PIXEL_UNPACK_BUFFER_BINDING);
  const mask = get(gl.COLOR_WRITEMASK);
  const flags = [gl.BLEND, gl.SCISSOR_TEST, gl.DITHER, gl.DEPTH_TEST, gl.STENCIL_TEST, gl.CULL_FACE,
    gl.RASTERIZER_DISCARD, gl.SAMPLE_COVERAGE, gl.SAMPLE_ALPHA_TO_COVERAGE].filter(key => gl.isEnabled(key));
  const stores = [gl.UNPACK_ALIGNMENT, gl.UNPACK_ROW_LENGTH, gl.UNPACK_SKIP_PIXELS, gl.UNPACK_SKIP_ROWS,
    gl.UNPACK_FLIP_Y_WEBGL, gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, gl.UNPACK_COLORSPACE_CONVERSION_WEBGL];
  const prev = stores.map(get);
  const units = [0, 1, 2, 3].map(i => {
    gl.activeTexture(gl.TEXTURE0 + i);
    return [get(gl.TEXTURE_BINDING_2D), get(gl.SAMPLER_BINDING)];
  });
  try {
    flags.forEach(key => gl.disable(key));
    gl.colorMask(true,true,true,true);
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    stores.forEach((key,i) => gl.pixelStorei(key,i === 0 ? 1 : 0));
    units.forEach((_, i) => gl.bindSampler(i, null));
    return render();
  } finally {
    units.forEach(([tex,sampler],i) => {
      gl.activeTexture(gl.TEXTURE0+i);
      gl.bindTexture(gl.TEXTURE_2D,tex);
      gl.bindSampler(i,sampler);
    });
    gl.activeTexture(active);
    gl.bindVertexArray(vao);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,framebuffer);
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER,unpack);
    gl.useProgram(program);
    gl.viewport(viewport[0],viewport[1],viewport[2],viewport[3]);
    gl.colorMask(mask[0],mask[1],mask[2],mask[3]);
    stores.forEach((key,i) => gl.pixelStorei(key,prev[i]));
    flags.forEach(key => gl.enable(key));
  }
}

export function createGpuWatercolorSession(gl: WebGL2RenderingContext): WatercolorSession | null {
  if (!gl || gl.isContextLost()) return null;
  const fbo = gl.createFramebuffer();
  const vao = gl.createVertexArray();
  const programs: WebGLProgram[] = [];
  const pool: WebGLTexture[] = [];
  function dispose() {
    gl.deleteFramebuffer(fbo);
    gl.deleteVertexArray(vao);
    for (const p of programs.splice(0)) gl.deleteProgram(p);
    for (const tex of pool.splice(0)) gl.deleteTexture(tex);
  }
  try {
    if (!fbo || !vao) throw new Error('Watercolor framebuffer allocation failed');
    const vs = compileShader(gl, gl.VERTEX_SHADER, LIQUIFY_VERTEX_SHADER);
    try {
      for (const source of [mixShader, edgeShader]) {
        const fs = compileShader(gl, gl.FRAGMENT_SHADER, source);
        try { programs.push(linkProgram(gl, vs, fs)); } finally { gl.deleteShader(fs); }
      }
    } finally { gl.deleteShader(vs); }
  } catch {
    dispose();
    return null;
  }

  function texture(index: number, unit: number, w: number, h: number, data: Float32Array | Uint8ClampedArray | null) {
    const t = pool[index] ?? gl.createTexture();
    if (!t) throw new Error('Watercolor texture allocation failed');
    pool[index] = t;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const fp = data instanceof Float32Array;
    gl.texImage2D(gl.TEXTURE_2D,0,fp ? gl.RGBA32F : gl.RGBA8,w,h,0,gl.RGBA,fp ? gl.FLOAT : gl.UNSIGNED_BYTE,data);
    return t;
  }

  function draw(tile: PaintTile, index: number): TextureTile {
    const { width, height, edge, contributions } = tile;
    const radius = edge?.rangePx ?? 0;
    gl.viewport(0,0,width,height);
    texture(0,0,width+2*radius,height+2*radius,tile.ink);
    texture(1,1,width,height,tile.inputs);
    const w = Math.max(1, Math.min(1024, contributions.length/4));
    const h = Math.max(1, Math.ceil(contributions.length/(w*4)));
    const packed = new Float32Array(w*h*4);
    packed.set(contributions);
    texture(2,2,w,h,packed);
    const mixed = texture(3,3,width,height,null);

    function pass(program: WebGLProgram, output: WebGLTexture, samplers: string[]) {
      gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, output, 0);
      if (gl.checkFramebufferStatus(gl.DRAW_FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Incomplete watercolor FBO');
      gl.useProgram(program);
      const location = (name: string) => gl.getUniformLocation(program,name);
      samplers.forEach((name,i) => gl.uniform1i(location(name),i));
      gl.uniform1i(location('radius'),radius);
      if (program === programs[1]) gl.uniform2f(location('strengths'),edge?.darkness ?? 0,edge?.opacityBoost ?? 0);
      gl.drawArrays(gl.TRIANGLES,0,3);
    }
    pass(programs[0], mixed, ['ink','inputs','contributions']);
    const output = texture(5+index,2,width,height,null);
    texture(4,2,width,height,tile.destination);
    pass(programs[1],output,['ink','inputs','destination','mixedInk']);
    return { x: tile.x, y: tile.y, width, height, texture: output };
  }

  return {
    dispose,
    render({ tiles, ...identity }) {
      if (gl.isContextLost() || !programs.length) return null;
      try {
        const textures = borrowed(gl, () => {
          gl.bindVertexArray(vao);
          gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER,fbo);
          return tiles.map(draw);
        });
        return !gl.isContextLost() && gl.getError() === gl.NO_ERROR ? { ...identity, ok: true, textures } : null;
      } catch {
        return null;
      }
    },
  };
}
