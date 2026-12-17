// SPDX-License-Identifier: MIT
import * as THREE from "three";
import { overlayLight } from "./overlay.js";

// Store the first entry, nearest exit and far wall separately. The original,
// opaque geometry stays in the picking scene, including during a section.
function surface(renderer, geometry, entry, equation, side, far = false) {
    const target = new THREE.WebGLRenderTarget(1, 1, {
        stencilBuffer: Boolean(entry),
        type: renderer.extensions.has("EXT_color_buffer_float") ? THREE.HalfFloatType : THREE.UnsignedByteType,
        minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter,
    });
    const scene = new THREE.Scene();
    scene.matrixAutoUpdate = false;
    const material = new THREE.ShaderMaterial({
        side,
        uniforms: { equation: { value: equation }, cut: { value: false }, origin: { value: 0 }, span: { value: 1 } },
        vertexShader: `
            varying vec3 n;
            varying vec2 distanceToCut;
            varying float depth;
            uniform vec4 equation;
            uniform float origin, span;
            void main() {
                vec4 eye = modelViewMatrix * vec4(position, 1.);
                n = normalize(normalMatrix * normal);
                distanceToCut = vec2(dot(equation, vec4(position, 1.)), dot(equation.xyz, normal));
                depth = .5 + (-eye.z - origin) / span;
                gl_Position = projectionMatrix * eye;
            }`,
        fragmentShader: `
            uniform bool cut;
            varying vec3 n;
            varying vec2 distanceToCut;
            varying float depth;
            void main() {
                #ifndef CAP
                if (cut && (distanceToCut.x < 0. || (distanceToCut.x == 0. && distanceToCut.y > 0.))) discard;
                #endif
                ${far ? "gl_FragDepth = 1. - gl_FragCoord.z;" : ""}
                #ifdef CAP
                gl_FragColor = vec4(n.xy * .5 + .5, depth, 1.);
                #else
                gl_FragColor = vec4(n.xy * .5 + .5, depth, .5);
                #endif
            }`,
    });
    const body = new THREE.Mesh(geometry, material);
    const stencil = entry?.stencil.clone();
    let cap;
    if (entry) {
        const plane = material.clone();
        plane.uniforms = material.uniforms;
        plane.defines = { CAP: 1 };
        Object.assign(plane, {
            side: THREE.DoubleSide, stencilWrite: true, stencilRef: 0, stencilFunc: THREE.NotEqualStencilFunc,
            stencilFail: THREE.ReplaceStencilOp, stencilZFail: THREE.ReplaceStencilOp, stencilZPass: THREE.ReplaceStencilOp,
        });
        cap = new THREE.Mesh(entry.cap.geometry, plane);
        body.renderOrder = entry.cap.renderOrder + 1;
        cap.renderOrder = entry.cap.renderOrder;
        scene.add(stencil, cap);
    }
    scene.add(body);
    return {
        target,
        draw(camera, matrix, size, origin, span, capFacing) {
            scene.matrix.copy(matrix);
            scene.matrixWorldNeedsUpdate = true;
            material.uniforms.origin.value = origin;
            material.uniforms.span.value = span;
            material.uniforms.cut.value = Boolean(entry?.outlineKey);
            if (cap) cap.visible = stencil.visible = entry.cap.visible && capFacing === (side === THREE.FrontSide);
            if (cap?.visible) {
                cap.position.copy(entry.cap.position);
                cap.scale.copy(entry.cap.scale);
                cap.quaternion.copy(entry.cap.quaternion);
            }
            target.setSize(size.x, size.y);
            renderer.setRenderTarget(target);
            renderer.render(scene, camera);
        },
        dispose() {
            target.dispose();
            material.dispose();
            cap?.material.dispose();
        },
    };
}

export function translucentModel(renderer, scene, entry, equation) {
    return shell(renderer, scene, entry.mesh.geometry, entry.layer.info.boundsMm, entry, equation);
}

// A modifier stays whole across Section cuts. Only the near wall pair contributes
// to its tint; keep the same light and dark contour treatments as the model.
export function translucentMask(renderer, scene, geometry) {
    geometry.computeBoundingBox();
    const { min, max } = geometry.boundingBox;
    return shell(renderer, scene, geometry, { min: min.toArray(), max: max.toArray(), size: max.clone().sub(min).toArray() });
}

function shell(renderer, scene, geometry, bounds, entry = null, equation = new THREE.Vector4()) {
    const passes = [surface(renderer, geometry, entry, equation, THREE.FrontSide),
        surface(renderer, geometry, entry, equation, THREE.BackSide)];
    if (entry) passes.push(surface(renderer, geometry, entry, equation, THREE.BackSide, true));
    const uniforms = {
        entry: { value: passes[0].target.texture }, exitFace: { value: passes[1].target.texture }, rear: { value: passes.at(-1).target.texture },
        pixel: { value: new THREE.Vector2() }, aspect: { value: 1 }, pigment: { value: new THREE.Vector3() },
        strength: { value: 1 },
    };
    const material = new THREE.ShaderMaterial({
        transparent: true, depthTest: false, depthWrite: false, uniforms,
        vertexShader: `varying vec2 v; void main() { v=uv; gl_Position=vec4(position.xy,0.,1.); }`,
        fragmentShader: `
            varying vec2 v;
            uniform sampler2D entry, exitFace, rear;
            uniform vec2 pixel;
            uniform float aspect;
            uniform vec3 pigment;
            uniform float strength;
            ${overlayLight}
            float line(vec4 a, vec4 b) {
                float jump = abs(a.b-b.b)*aspect;
                return max(max(step(.25,abs(a.a-b.a)),smoothstep(.16,.80,length(a.rg-b.rg)*2.)),smoothstep(.075,.28,jump));
            }
            float rim(sampler2D map, vec4 s) {
                vec2 x=vec2(pixel.x,0.), y=vec2(0.,pixel.y);
                #ifdef LIGHT_CONTOURS
                float axial=line(s,texture2D(map,v+x))+line(s,texture2D(map,v-x))
                           +line(s,texture2D(map,v+y))+line(s,texture2D(map,v-y));
                float diagonal=line(s,texture2D(map,v+x+y))+line(s,texture2D(map,v-x-y))
                              +line(s,texture2D(map,v+x-y))+line(s,texture2D(map,v-x+y));
                return min(1.,.57*axial+.18*diagonal);
                #else
                return max(max(line(s,texture2D(map,v+x)),line(s,texture2D(map,v-x))),
                           max(line(s,texture2D(map,v+y)),line(s,texture2D(map,v-y))));
                #endif
            }
            vec3 facing(vec4 s) {
                vec2 xy=2.*s.rg-1.;
                return vec3(xy,sqrt(max(0.,1.-dot(xy,xy))));
            }
            void main() {
                vec4 f=texture2D(entry,v), b=texture2D(exitFace,v), r=texture2D(rear,v);
                #ifdef LIGHT_CONTOURS
                vec3 ink=.035+.245*pigment;
                if (max(f.a,b.a)<.25) {
                    float fringe=rim(entry,f);
                    if (fringe==0.) discard;
                    gl_FragColor=vec4(ink,.35*fringe);
                    return;
                }
                #else
                if (max(f.a,b.a)<.25) discard;
                #endif
                if (f.a<.25) f=b;
                if (b.a<.25) b=f;
                vec3 n=facing(f), inside=facing(b);
                float depth=max(0.,(b.b-f.b)*aspect), farDepth=max(0.,(r.b-f.b)*aspect);
                float nearRim=rim(entry,f);
                #ifdef LIGHT_CONTOURS
                float innerRim=rim(exitFace,b)*(.46+.30*exp(-.72*depth));
                float farRim=rim(rear,r)*(.25+.25*exp(-.67*farDepth));
                #else
                float innerRim=rim(exitFace,b)*exp(-.53*depth);
                float farRim=rim(rear,r)*exp(-.72*farDepth);
                #endif
                vec3 sun=normalize(vec3(-.42,.68,.72));
                vec3 eye=normalize(vec3((.5-v)*.72,1.));
                float sheen=pow(1.-abs(dot(n,eye)),2.);
                float key=.54+.39*max(0.,dot(n,sun))+.17*sheen;
                float wall=(.48+.52*dot(inside,sun))/(1.+depth*depth*depth);
                float density=1.-exp(-1.25*depth);
                float satin=pow(max(0.,dot(reflect(-eye,n),sun)),8.);
                ${entry ? `
                vec3 color=(.12+.85*pigment)*mix(.70,.88,density)*key;
                color+=mix(vec3(.37),pigment,.33)*wall+vec3(.16)*sheen;
                color+=vec3(.18)*satin+vec3(.075)*smoothstep(.0,.55,farDepth-depth);
                float alpha=.50+.23*density+.12*sheen;
                if (f.a>.75) { color=.17+.59*pigment; alpha=.91; }
                ` : `
                float grazing=1.-abs(dot(n,eye));
                vec3 color=pigment*(.35+.84*incident(n))+.29*satin+.08*wall;
                float alpha=strength*(.038+.49*pow(grazing,1.3)+.23*satin+.035*density);
                `}
                #ifdef LIGHT_CONTOURS
                // Composite only the strongest rim, so coincident layers never double the stroke.
                float edge=max(.93*nearRim,max(innerRim,farRim));
                float opacity=alpha+edge*(1.-alpha);
                gl_FragColor=vec4(mix(color,ink,edge/opacity),opacity);
                #else
                float edge=max(nearRim,max(.94*innerRim,.65*farRim));
                color=mix(color,mix(pigment,vec3(1.),.76),edge);
                gl_FragColor=vec4(color,mix(alpha,.98,edge));
                #endif
            }`,
    });
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), material);
    quad.frustumCulled = false;
    quad.renderOrder = entry ? 2 : 22;
    quad.visible = false;
    scene.add(quad);
    const span = Math.hypot(...bounds.size) || 1;
    const center = new THREE.Vector3(...bounds.min).lerp(new THREE.Vector3(...bounds.max), 0.5);
    uniforms.aspect.value = span / (Math.min(...bounds.size) || span);
    return {
        quad,
        draw(camera, matrix, plane, color, light, strength = 1) {
            uniforms.strength.value = strength;
            if (Boolean(material.defines.LIGHT_CONTOURS) !== light) {
                material.defines = light ? { LIGHT_CONTOURS: 1 } : {};
                material.needsUpdate = true;
            }
            const size = renderer.getDrawingBufferSize(new THREE.Vector2());
            const origin = -center.clone().applyMatrix4(matrix).applyMatrix4(camera.matrixWorldInverse).z;
            const capFacing = entry && plane.distanceToPoint(camera.position.clone().applyMatrix4(matrix.clone().invert())) < 0;
            uniforms.pixel.value.set(renderer.getPixelRatio() / size.x, renderer.getPixelRatio() / size.y);
            uniforms.pigment.value.fromArray(color);
            for (const pass of passes) pass.draw(camera, matrix, size, origin, span, capFacing);
        },
        dispose() {
            for (const pass of passes) pass.dispose();
            scene.remove(quad);
            quad.geometry.dispose();
            material.dispose();
        },
    };
}
