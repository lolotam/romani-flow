import {
  BoxGeometry, BufferGeometry, Color, CylinderGeometry, Float32BufferAttribute,
  Group, Mesh, MeshStandardMaterial, SphereGeometry, TorusGeometry,
} from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';

export const white = '#fffefa', ink = '#173952', teal = '#009e91', sea = '#006362';
export const gold = '#ffae38', mint = '#8be2cc', glass = '#6abacf', grey = '#d9e8ec';

export function group(parent: Group, x: number, y: number, z: number, turn = 0) {
  const node = new Group();
  node.position.set(x, y, z);
  node.rotation.y = turn;
  parent.add(node);
  return node;
}

function part(parent: Group, color: string, x: number, y: number, z: number, shape: BufferGeometry) {
  const mesh = new Mesh(shape, new MeshStandardMaterial({ color }));
  mesh.position.set(x, y, z);
  parent.add(mesh);
  return mesh;
}

export function box(parent: Group, color: string, x: number, y: number, z: number,
  w: number, h: number, d: number, round = 0) {
  const geo = round ? new RoundedBoxGeometry(w, h, d, 2, round) : new BoxGeometry(w, h, d);
  return part(parent, color, x, y, z, geo);
}

export function oval(parent: Group, color: string, x: number, y: number, z: number,
  w: number, h = w, d = w) {
  const mesh = part(parent, color, x, y, z, new SphereGeometry(1, 20, 14));
  mesh.scale.set(w, h, d);
  return mesh;
}

export function cylinder(parent: Group, color: string, x: number, y: number, z: number,
  radius: number, height: number, top = radius) {
  return part(parent, color, x, y, z, new CylinderGeometry(top, radius, height, radius > .3 ? 48 : 16));
}

export function ring(parent: Group, color: string, x: number, y: number, z: number,
  radius: number, width: number) {
  return part(parent, color, x, y, z, new TorusGeometry(radius, width, 10, 40));
}

export function badge(parent: Group, x: number, y: number, z: number, radius: number) {
  const node = group(parent, x, y, z, .18);
  node.scale.setScalar(radius);
  cylinder(node, teal, 0, 0, 0, 1, .24).rotation.x = Math.PI / 2;
  ring(node, '#42d3b2', 0, 0, .08, .95, .07);
  box(node, white, -.27, -.12, .16, .64, .19, .13, .06).rotation.z = -.8;
  box(node, white, .19, .04, .16, 1.06, .19, .13, .06).rotation.z = .82;
  return node;
}

// Everything on one island moves together. Bake transforms and colours once
// so hundreds of small details share one draw call and one shadow caster.
export function bake(model: Group) {
  const parts: BufferGeometry[] = [];
  model.updateMatrixWorld();
  model.traverse(child => {
    if (!(child instanceof Mesh)) return;
    const color: Color = child.material.color;
    const geometry = child.geometry.index ? child.geometry.toNonIndexed() : child.geometry;
    geometry.applyMatrix4(child.matrixWorld);
    geometry.deleteAttribute('uv');
    const count = geometry.getAttribute('position').count;
    const colors = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) color.toArray(colors, i * 3);
    geometry.setAttribute('color', new Float32BufferAttribute(colors, 3));
    parts.push(geometry);
    child.material.dispose();
    child.geometry.dispose();
  });
  const geometry = mergeGeometries(parts);
  const mesh = new Mesh(geometry, new MeshStandardMaterial({ vertexColors: true, roughness: .77 }));
  mesh.castShadow = mesh.receiveShadow = true;
  return mesh;
}
