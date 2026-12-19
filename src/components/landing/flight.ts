import {
  DirectionalLight, Group, HemisphereLight, Mesh, PCFShadowMap, PerspectiveCamera,
  Scene, Vector3, WebGLRenderer,
} from 'three';
import { archive, employees, reminders } from './islands';
import { bake, oval, white } from './model';

const smooth = (t: number) => {
  const x = Math.max(0, Math.min(1, t));
  return x * x * (3 - 2 * x);
};

function route() {
  const bridge = new Group();
  for (let i = 0; i <= 16; i++) {
    const f = i / 16;
    oval(bridge, i === 8 ? '#ffbc4c' : white, f * 4.4, .38 + Math.sin(f * Math.PI) * .95,
      -f * 1.84, i === 8 ? .14 : .074);
  }
  return bake(bridge);
}

// Scroll World's dive and aerial connector share the same camera, scene and
// scroll coordinate. Every pose is reversible, including the joining frames.
export function createFlight(canvas: HTMLCanvasElement) {
  const context = canvas.getContext('webgl2', { alpha: true, antialias: true });
  if (!context) return;
  const renderer = new WebGLRenderer({ canvas, context, alpha: true, antialias: true });
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = PCFShadowMap;
  const scene = new Scene();
  const camera = new PerspectiveCamera(29, 1, .5, 90);
  const light = new DirectionalLight('#fff1d8', 2.14);
  light.castShadow = true;
  light.shadow.mapSize.set(1536, 1536);
  Object.assign(light.shadow.camera, { left: -10, right: 10, top: 10, bottom: -10, near: 1, far: 45 });
  light.shadow.bias = -.00016;
  light.shadow.normalBias = .016;
  light.shadow.radius = 3;
  const fill = new DirectionalLight('#cdefff', .87);
  fill.position.set(3, 6, -5);
  scene.add(new HemisphereLight('#fffefd', '#bbdeeb', 1.78), light, light.target, fill);

  const spacing = new Vector3(11.4, 0, -4.8);
  const models = [archive, employees, reminders].map((make, i) => {
    const model = make();
    model.position.copy(spacing).multiplyScalar(i);
    scene.add(model);
    return model;
  });
  const links = models.slice(1).map((_, i) => {
    const dots = route();
    dots.position.copy(spacing).multiplyScalar(i).add(new Vector3(3.5, 0, -1.48));
    scene.add(dots);
    return dots;
  });
  const target = new Vector3();
  let distance = 0;
  let portrait = false;

  function resize() {
    const { clientWidth: w, clientHeight: h } = canvas;
    if (!w || !h) return;
    portrait = window.matchMedia('(max-width: 760px) and (orientation: portrait)').matches;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, portrait ? 2 : 1.65));
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    const span = Math.max(8.85, (portrait ? 10.7 : 11.25) / camera.aspect);
    distance = span / (2 * Math.tan(camera.fov * Math.PI / 360));
  }

  function draw(position: number) {
    const leg = Math.min(1, Math.floor(position));
    const phase = position - leg;
    const travel = smooth((phase - .17) / .66);
    const rise = Math.sin(travel * Math.PI);
    const dive = Math.sin(Math.PI * smooth(phase / .4));
    const arrival = smooth((phase - .67) / .33);
    const index = leg + travel;
    const orbit = .51 - index * .09 - dive * .33 + rise * .27 + .11 * Math.sin(arrival * Math.PI);
    const pitch = (portrait ? .41 : .45) - dive * .21 + rise * .36;
    const radius = distance * (1 - dive * .075 + rise * .59);
    target.copy(spacing).multiplyScalar(index);
    target.y = 1.18 + dive * .39 - rise * .68;
    camera.position.setFromSphericalCoords(radius, Math.PI / 2 - pitch, orbit).add(target);
    camera.lookAt(target);
    light.target.position.copy(target);
    light.position.copy(target).add(new Vector3(-6, 11, 6));
    // Keep neighbouring islands out of the frustum on ultra-wide canvases.
    models.forEach((item, i) => { item.visible = Math.abs(index - i) < 1; });
    links.forEach((item, i) => {
      item.scale.y = smooth((rise - .22) * 2);
      item.visible = i === leg && item.scale.y > 0;
    });
    renderer.render(scene, camera);
  }

  resize();
  return {
    draw, resize,
    dispose() {
      scene.traverse(item => {
        if (item instanceof Mesh) {
          item.geometry.dispose();
          item.material.dispose();
        }
      });
      light.shadow.dispose();
      renderer.dispose();
    },
  };
}
