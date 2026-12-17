// SPDX-License-Identifier: MIT
import * as THREE from "three";
import { SIDE_RGB } from "./review.js";

export const overlayLight = `float incident(vec3 n) {
    return .46 + .26 * abs(n.z) + .28 * max(0., dot(n, normalize(vec3(-.35,.52,.8))));
}`;

const screenVertex = `varying vec2 v; void main() { v=uv; gl_Position=vec4(position.xy,0.,1.); }`;

// Count crossings behind the visible surface (including the Section cap). Odd
// parity means inside, even on a concave mask or one with disconnected shells.
export function maskContact(renderer, scene, parent, geometry) {
    const target = new THREE.WebGLRenderTarget(1, 1, {
        stencilBuffer: true, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
    });
    const pass = new THREE.Scene();
    pass.matrixAutoUpdate = false;
    const stencil = parent.stencil.clone(), cap = parent.cap.clone(), body = parent.mesh.clone();
    cap.onAfterRender = (r) => r.clearStencil();
    const invert = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
        side: THREE.DoubleSide, colorWrite: false, depthWrite: false,
        stencilWrite: true, stencilZFail: THREE.InvertStencilOp,
    }));
    invert.renderOrder = 100;
    // Encode contact as half alpha, distinct from the opaque part and clear background.
    const plane = new THREE.PlaneGeometry(2, 2);
    const mark = new THREE.Mesh(plane, new THREE.ShaderMaterial({
        vertexShader: screenVertex, fragmentShader: `void main() { gl_FragColor=vec4(0.,0.,0.,.5); }`,
        stencilWrite: true, stencilFunc: THREE.NotEqualStencilFunc, depthTest: false, depthWrite: false,
    }));
    mark.renderOrder = 101;
    mark.frustumCulled = false;
    pass.add(stencil, cap, body, invert, mark);
    const uniforms = {
        map: { value: target.texture }, pixel: { value: new THREE.Vector2() }, light: { value: false }, accent: { value: 1 },
    };
    const quad = new THREE.Mesh(plane, new THREE.ShaderMaterial({
        uniforms, vertexShader: screenVertex, depthTest: false, depthWrite: false, transparent: true,
        fragmentShader: `
            uniform sampler2D map;
            uniform vec2 pixel;
            uniform bool light;
            uniform float accent;
            varying vec2 v;
            float edge(vec2 delta) { return step(.8,texture2D(map,v+delta).a); }
            void main() {
                float a=texture2D(map,v).a;
                if (a<.3 || a>.8) discard;
                vec2 x=vec2(pixel.x,0.), y=vec2(0.,pixel.y);
                float line=max(max(edge(x),edge(-x)),max(edge(y),edge(-y)));
                vec3 ink=light ? vec3(.02,.15,.42) : vec3(.75,.94,1.);
                gl_FragColor=vec4(mix(vec3(.12,.4,1.),ink,line),mix(.58*accent,1.,line));
            }`,
    }));
    quad.frustumCulled = false;
    quad.renderOrder = 23;
    quad.visible = false;
    scene.add(quad);
    return {
        quad,
        draw(camera, matrix, light, translucent) {
            const size = renderer.getDrawingBufferSize(new THREE.Vector2());
            target.setSize(size.x, size.y);
            pass.matrix.copy(matrix);
            pass.matrixWorldNeedsUpdate = true;
            stencil.visible = parent.stencil.visible;
            cap.visible = parent.cap.visible;
            cap.position.copy(parent.cap.position);
            cap.scale.copy(parent.cap.scale);
            cap.quaternion.copy(parent.cap.quaternion);
            uniforms.light.value = light;
            uniforms.accent.value = translucent ? 0.6 : 1;
            uniforms.pixel.value.set(1.8 * renderer.getPixelRatio() / size.x, 1.8 * renderer.getPixelRatio() / size.y);
            renderer.setRenderTarget(target);
            renderer.render(pass, camera);
        },
        dispose() {
            target.dispose();
            plane.dispose();
            for (const obj of [quad, mark, invert]) obj.material.dispose();
            quad.removeFromParent();
        },
    };
}

function surface(uniforms, kind) {
    const cap = kind === "cap", exit = kind === "exit";
    const material = new THREE.ShaderMaterial({
        side: cap ? THREE.DoubleSide : exit ? THREE.BackSide : THREE.FrontSide,
        uniforms,
        vertexShader: `
            uniform vec4 equation;
            varying vec2 clipAt;
            varying vec3 n;
            varying float z;
            void main() {
                vec4 eye = modelViewMatrix * vec4(position, 1.);
                clipAt = vec2(dot(vec4(position, 1.), equation), dot(normal, equation.xyz));
                n = normalMatrix * normal;
                z = -eye.z;
                gl_Position = projectionMatrix * eye;
            }`,
        fragmentShader: `
            uniform bool cut;
            uniform float scaleDepth, centerDepth;
            varying vec2 clipAt;
            varying vec3 n;
            varying float z;
            ${overlayLight}
            void main() {
                ${cap ? "" : "if (cut && (clipAt.x < 0. || (clipAt.x == 0. && clipAt.y > 0.))) discard;"}
                float d = .5 + (z - centerDepth) * scaleDepth;
                float light = incident(normalize(n));
                gl_FragColor = vec4(${cap ? "1., 1." : "light, 0."}, d, d);
            }`,
    });
    if (cap) Object.assign(material, {
        stencilWrite: true, stencilRef: 0, stencilFunc: THREE.NotEqualStencilFunc,
        stencilFail: THREE.ReplaceStencilOp, stencilZFail: THREE.ReplaceStencilOp, stencilZPass: THREE.ReplaceStencilOp,
    });
    // Keep incident light, cut face and entry depth; replace only the exit depth.
    if (exit) Object.assign(material, {
        blending: THREE.CustomBlending, blendSrc: THREE.ZeroFactor, blendDst: THREE.OneFactor,
        blendSrcAlpha: THREE.OneFactor, blendDstAlpha: THREE.ZeroFactor,
    });
    return material;
}

function region(renderer, geometry, stencil, equation) {
    const target = new THREE.WebGLRenderTarget(1, 1, {
        stencilBuffer: true,
        type: renderer.extensions.has("EXT_color_buffer_float") ? THREE.HalfFloatType : THREE.UnsignedByteType,
        minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
    });
    const uniforms = { equation: { value: equation }, cut: { value: false }, scaleDepth: { value: 1 }, centerDepth: { value: 0 } };
    const pass = new THREE.Scene();
    const cap = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), surface(uniforms, "cap"));
    const entry = new THREE.Mesh(geometry, surface(uniforms, "entry"));
    const exit = new THREE.Mesh(geometry, surface(uniforms, "exit"));
    cap.renderOrder = 2;
    entry.renderOrder = 3;
    exit.renderOrder = 4;
    exit.onBeforeRender = (r) => r.clearDepth();
    pass.add(stencil, cap, entry, exit);
    return {
        target,
        draw(camera, size, origin, scale, plane) {
            uniforms.centerDepth.value = origin;
            uniforms.scaleDepth.value = scale;
            uniforms.cut.value = cap.visible = stencil.visible = Boolean(plane);
            if (plane) {
                cap.position.copy(plane.position);
                cap.scale.copy(plane.scale);
                cap.quaternion.copy(plane.quaternion);
            }
            target.setSize(size.x, size.y);
            renderer.setRenderTarget(target);
            renderer.render(pass, camera);
        },
        dispose() {
            target.dispose();
            cap.geometry.dispose();
            for (const object of [cap, entry, exit, ...stencil.children]) object.material.dispose();
        },
    };
}

// Each region has its own depth buffer. A shell cannot occlude its contents.
export function materialOverlay(renderer, scene, inputs, equation, makeStencil) {
    const passes = inputs.map((input) => input && region(renderer, input.geometry, makeStencil(input.geometry), equation));
    const empty = new THREE.DataTexture(new Uint8Array(4), 1, 1);
    empty.needsUpdate = true;
    const texture = (i) => ({ value: passes[i]?.target.texture ?? empty });
    const uniforms = {
        A: texture(0), B: texture(1), C: texture(2),
        aColor: { value: new THREE.Vector3() }, bColor: { value: new THREE.Vector3() },
        mixColor: { value: new THREE.Vector3(...(inputs[2]?.owned ? SIDE_RGB.both : SIDE_RGB.context)) },
        pixel: { value: new THREE.Vector2() }, ratio: { value: 1 },
    };
    const material = new THREE.ShaderMaterial({
        transparent: true, depthTest: false, depthWrite: false, uniforms,
        vertexShader: screenVertex,
        fragmentShader: `
            varying vec2 v;
            uniform sampler2D A, B, C;
            uniform vec3 aColor, bColor, mixColor;
            uniform vec2 pixel;
            uniform float ratio;
            // r = incident light, g = cut face, b/a = entry and exit depths.
            float difference(vec4 s, vec4 t) {
                vec2 dz = abs(s.ba-t.ba);
                return max(abs(s.g-t.g), max(abs(s.r-t.r), smoothstep(.004,.026,max(dz.x,dz.y))));
            }
            float rim(sampler2D map, vec4 s) {
                vec2 u=vec2(pixel.x,0.), w=vec2(0.,pixel.y);
                return max(max(difference(s,texture2D(map,v+u)),difference(s,texture2D(map,v-u))),
                           max(difference(s,texture2D(map,v+w)),difference(s,texture2D(map,v-w))));
            }
            vec3 shade(vec3 tint, vec4 s) {
                float thickness=max(s.a-s.b,0.);
                float k=.68+.32*smoothstep(.04,.18,thickness);
                return tint*s.r*mix(k,1.,s.g);
            }
            void main() {
                vec4 a=texture2D(A,v), b=texture2D(B,v), c=texture2D(C,v);
                bool hasA=a.r>0., hasB=b.r>0., hasCommon=c.r>0.;
                if (!hasA && !hasB && !hasCommon) discard;
                vec3 ac=shade(aColor,a), bc=shade(bColor,b), cc=shade(mixColor,c);
                vec4 e=hasA?a:b;
                vec3 exclusive=hasA?ac:bc;
                float edge=max(max(rim(A,a),rim(B,b)),rim(C,c));
                if (hasA && hasB) {
                    bool nearA=a.b<=b.b;
                    e=nearA?a:b;
                    vec3 nearTint=nearA?ac:bc, farTint=nearA?bc:ac;
                    // Two different depths are not an intersection. Keep the pigments separate.
                    float band=step(.55,cos((gl_FragCoord.x+gl_FragCoord.y)*.56/ratio));
                    exclusive=mix(nearTint,farTint,mix(.09,.89,band)*(1.-.76*e.g));
                }
                vec3 color=hasCommon?cc:exclusive;
                float alpha=hasCommon?.64:.78;
                if (hasCommon && (hasA || hasB)) {
                    bool nearer=e.b<c.b;
                    float underneath=nearer?.90:.84;
                    vec3 front=nearer?exclusive:cc, back=nearer?cc:exclusive;
                    color=mix(front,back,underneath);
                    if (nearer) color=min(vec3(1.),color*1.07);
                    alpha=.89;
                }
                if (max(max(a.g,b.g),c.g)>.5) {
                    vec3 cap=a.g>.5?ac:b.g>.5?bc:cc;
                    float z=a.g>.5?a.b:b.g>.5?b.b:c.b;
                    if ((!hasA||a.b>=z-.0001) && (!hasB||b.b>=z-.0001) && (!hasCommon||c.b>=z-.0001)) {
                        color=mix(color,cap,.76);
                        edge*=.52;
                        alpha=.88;
                    }
                }
                color=mix(color,min(vec3(1.),color*1.28+.12),edge*.86);
                gl_FragColor=vec4(color,mix(alpha,.96,edge));
            }`,
    });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
    quad.frustumCulled = false;
    quad.renderOrder = 2;
    scene.add(quad);
    return {
        swap() {
            [passes[0], passes[1]] = [passes[1], passes[0]];
            [uniforms.A.value, uniforms.B.value] = [uniforms.B.value, uniforms.A.value];
        },
        draw(cam, bounds, planes, aColor, bColor) {
            if (aColor) uniforms.aColor.value.fromArray(aColor);
            if (bColor) uniforms.bColor.value.fromArray(bColor);
            const size = renderer.getDrawingBufferSize(new THREE.Vector2());
            cam.updateMatrixWorld();
            const origin = -bounds.getCenter(new THREE.Vector3()).applyMatrix4(cam.matrixWorldInverse).z;
            const scale = 1 / bounds.getSize(new THREE.Vector3()).length();
            const ratio = uniforms.ratio.value = renderer.getPixelRatio();
            uniforms.pixel.value.set(ratio / size.x, ratio / size.y);
            const saved = renderer.getRenderTarget();
            try {
                passes.forEach((p, i) => p?.draw(cam, size, origin, scale, planes[i]));
            } finally {
                renderer.setRenderTarget(saved);
            }
        },
        dispose() {
            for (const pass of passes) pass?.dispose();
            for (const input of inputs) if (input?.owned) input.geometry.dispose();
            scene.remove(quad);
            quad.geometry.dispose();
            material.dispose();
            empty.dispose();
        },
    };
}
