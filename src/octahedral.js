// octahedral.js — octahedral direction lookup + cheap Fresnel, for baked reflection probes.
//
// Why: probes stored as equirectangular images (e.g. 1024x512) need atan() + asin() on every reflecting
// pixel (twice on a floor that samples two probes). On a phone GPU that is dozens of ALU ops per pixel.
// An octahedral layout needs only abs + divide, no trigonometry, and a 512x512 (256x256 on phones) image
// holds the same sphere at half the memory.
import * as THREE from 'three';

/** uv scale for an N x N probe image with a 1-texel border (the border avoids bleeding across edges). */
export const octScale = (N) => 0.5 * (N - 2) / N;

/** GLSL helper. `d` does not need to be normalized. Returns the uv to sample the probe with. */
export const octGlsl = (N) => /* glsl */`
vec2 octUv(vec3 d) {
    d /= (abs(d.x) + abs(d.y) + abs(d.z));
    vec2 o = d.y >= 0.0 ? d.xz : (1.0 - abs(d.zx)) * vec2(d.x >= 0.0 ? 1.0 : -1.0, d.z >= 0.0 ? 1.0 : -1.0);
    return o * ${octScale(N).toFixed(8)} + 0.5;
}
`;

/** TSL twin of octGlsl. Pass the TSL namespace: `octTsl(TSL, dirNode, 512)`. */
export function octTsl(T, d0, N) {
    const d = d0.div(T.abs(d0.x).add(T.abs(d0.y)).add(T.abs(d0.z))).toVar();
    const sign = T.vec2(T.select(d.x.greaterThanEqual(0), T.float(1), T.float(-1)), T.select(d.z.greaterThanEqual(0), T.float(1), T.float(-1)));
    const folded = T.vec2(1).sub(T.abs(d.zx)).mul(sign);
    const o = T.select(d.y.greaterThanEqual(0), d.xz, folded);
    return o.mul(octScale(N)).add(0.5);
}

/** Texture settings for an octahedral probe image: no flipY, no mipmaps, clamped (the 1-texel border makes wrapping unnecessary). */
export const OCT_TEXTURE = {
    flipY: false, colorSpace: THREE.SRGBColorSpace,
    wrapS: THREE.ClampToEdgeWrapping, wrapT: THREE.ClampToEdgeWrapping,
    generateMipmaps: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
};

/** Schlick Fresnel with multiplications instead of pow(1-nv, 5) (pow = exp + log on mobile GPUs). */
export const FRESNEL_GLSL = /* glsl */`
float fresnel5(float f0, float nv) { float k = 1.0 - nv; float k2 = k * k; return f0 + (1.0 - f0) * (k2 * k2 * k); }
`;
export function fresnelTsl(f0, nv) {
    const k = nv.oneMinus().toVar(), k2 = k.mul(k).toVar();
    return f0.add(f0.oneMinus().mul(k2.mul(k2).mul(k)));
}
