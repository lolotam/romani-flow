import { Group } from 'three';
import { badge, bake, box, cylinder, glass, gold, grey, group, ink, mint, oval, ring, sea, teal, white } from './model';

const leaf = '#5ecb94', grass = '#b2e3a0', peach = '#f8b281';

function tree(root: Group, x: number, z: number, s: number, color: string) {
  const t = group(root, x, 0, z);
  t.scale.setScalar(s);
  cylinder(t, '#9c6241', 0, .69, 0, .075, 1.36, .045);
  oval(t, color, 0, 1.42, 0, .46, .82, .46);
  oval(t, color, .18, 1.15, .12, .34, .5, .34);
  oval(t, leaf, 0, .09, 0, .34, .14, .29);
}

function person(root: Group, x: number, z: number, coat: string, turn = 0) {
  const p = group(root, x, 0, z, turn);
  for (const sign of [-1, 1]) {
    cylinder(p, ink, .078 * sign, .225, 0, .055, .37);
    box(p, sea, .078 * sign, .055, .035, .12, .11, .2, .045);
    oval(p, coat, .164 * sign, .56, 0, .055, .19, .062).rotation.z = .13 * sign;
    oval(p, peach, .19 * sign, .39, 0, .048, .068, .048);
  }
  box(p, coat, 0, .55, 0, .31, .44, .23, .1);
  cylinder(p, peach, 0, .78, 0, .067, .16);
  oval(p, peach, 0, .94, 0, .148, .17, .158);
  oval(p, ink, 0, 1.036, -.035, .167, .106, .16);
  box(p, white, .068, .623, .115, .08, .056, .01);
  return p;
}

function island() {
  const root = new Group();
  box(root, '#9bcfca', 0, -.46, 0, 7.85, .57, 6.38, .27);
  box(root, '#edf8f4', 0, -.26, 0, 8.04, .46, 6.54, .225);
  box(root, '#e0f0ec', 0, -.08, 0, 7.99, .16, 6.48, .08);
  for (const side of [-1, 1]) {
    box(root, grass, side * 3.22, .03, -.53, 1.2, .12, 4.84, .06);
    tree(root, side * 3.38, -1.95, 1.19, leaf);
    tree(root, side * 3.12, -1.06, .86, '#98d959');
    tree(root, side * 3.42, .35, .97, '#1ea983');
    for (let i = 0; i < 5; i++) {
      oval(root, i % 2 ? leaf : '#91d561', side * (3 + .14 * (i % 3)), .22, .88 + i * .24, .28, .28, .26);
    }
  }
  return root;
}

function plus(node: Group, x: number, y: number, z: number, size: number, color: string) {
  box(node, color, x, y, z, size, .31 * size, .085, .04);
  box(node, color, x, y, z + .002, .31 * size, size, .085, .04);
}

function van(root: Group) {
  const v = group(root, -1.92, .02, 2.5, -.06);
  box(v, white, -.24, .56, 0, 1.45, .97, .88, .12);
  box(v, white, .78, .48, 0, .74, .8, .85, .13);
  box(v, ink, .826, .66, 0, .61, .35, .86, .085);
  box(v, glass, 1.12, .66, 0, .04, .28, .7);
  box(v, teal, .075, .39, 0, 2.13, .13, .895, .025);
  box(v, gold, .73, .93, 0, .2, .12, .43, .04);
  box(v, ink, 1.127, .24, 0, .13, .12, .87, .028);
  plus(v, -.28, .74, .455, .39, teal);
  for (const x of [-.6, .77]) {
    for (const z of [-.42, .42]) {
      cylinder(v, ink, x, .208, z, .211, .15).rotation.x = Math.PI / 2;
      cylinder(v, grey, x, .208, z, .11, .17).rotation.x = Math.PI / 2;
    }
  }
}

export function archive() {
  const root = island();
  const office = group(root, -.94, 0, -.46);
  box(office, white, 0, 1.62, 0, 3.34, 3.24, 3.02, .16);
  for (const level of [.72, 1.94]) {
    box(office, sea, 0, level, 0, 3.36, 1.03, 3.04, .08);
    for (let i = 0; i < 5; i++) {
      box(office, i === 2 ? '#357c99' : glass, (i - 2) * .64, level, 1.526, .578, .91, .024);
      box(office, '#488da6', 1.682, level, (i - 2) * .568, .024, .91, .49);
    }
    box(office, white, 0, level + .574, 0, 3.55, .155, 3.21, .07);
  }
  box(office, teal, 0, 2.94, 0, 3.51, .67, 3.2, .108);
  box(office, white, 0, 3.31, 0, 3.68, .18, 3.37, .085);
  box(office, grey, 0, 3.414, 0, 3.25, .04, 2.94);
  for (const x of [-1.06, -.34]) {
    box(office, white, x, 3.58, -.67, .63, .33, .71, .043);
    cylinder(office, '#91aab8', x, 3.75, -.67, .204, .022);
  }
  box(office, white, 0, 2.91, 1.65, 1.14, 1.14, .22, .1);
  plus(office, 0, 2.91, 1.8, .83, teal);
  for (const x of [-.72, .72]) cylinder(office, white, x, .65, 1.98, .057, 1.3);
  box(office, teal, 0, 1.39, 1.9, 1.97, .16, 1.08, .07);
  box(office, white, 0, .056, 1.89, 1.9, .11, .96, .045);
  box(office, white, 0, .135, 1.79, 1.73, .1, .77, .04);
  const folder = group(root, 1.58, .08, -.22, .17);
  folder.rotation.z = -.096;
  box(folder, '#007e74', 0, 1.89, -.48, 2.92, 3.78, .24, .115);
  box(folder, '#007e74', -.82, 3.73, -.48, 1.25, .66, .24, .11);
  box(folder, '#fdc161', .05, 2.23, -.22, 2.59, 3.98, .14, .06).rotation.z = -.085;
  box(folder, grey, -.03, 2.32, -.04, 2.56, 4.35, .12, .06).rotation.z = .1;
  box(folder, white, 0, 2.36, .1, 2.57, 4.32, .14, .066);
  box(folder, teal, -.56, 4.09, .19, .87, .15, .065, .03);
  for (const y of [3.22, 3.49, 3.76]) box(folder, '#aecbd4', 0, y, .19, 1.99, .096, .045, .02);
  box(folder, '#18bca6', 0, 1.53, .49, 2.97, 3.03, .27, .13).rotation.x = .127;
  badge(folder, .03, 1.67, .69, .77);
  box(root, '#7894a4', 0, .011, 2.559, 7.7, .021, 1.08);
  for (let i = 0; i < 5; i++) box(root, white, .33 + i * .18, .023, 2.56, .1, .01, .75);
  for (let i = 0; i < 4; i++) box(root, white, 1.71 + i * .595, .023, 2.56, .28, .01, .055);
  person(root, .23, 1.73, gold, -1.62);
  person(root, 2.52, 1.42, sea, -.65);
  van(root);
  return bake(root);
}

function plants(root: Group, x: number, z: number) {
  cylinder(root, '#e48958', x, .34, z, .31, .68, .46);
  for (let i = 0; i < 8; i++) {
    const stem = group(root, x, .63, z, i * .79);
    oval(stem, [teal, leaf, sea][i % 3], .26, .49, 0, .18, .52 + i % 3 * .19, .1).rotation.z = -.46;
  }
}

export function employees() {
  const root = island();
  const pass = group(root, -.13, .14, -.88, .12);
  pass.rotation.x = -.115;
  box(pass, teal, 0, 2.1, 0, 4.76, 3.94, .4, .18);
  box(pass, white, 0, 1.85, .2, 4.77, 3.11, .28, .14);
  box(pass, sea, 0, 3.78, .21, 1.02, .21, .07, .03);
  box(pass, gold, 0, 4.13, .26, .62, .86, .18, .09);
  ring(pass, '#e2a448', 0, 4.58, .26, .32, .079);
  cylinder(pass, mint, -1.19, 2.07, .37, .854, .071).rotation.x = 1.571;
  oval(pass, sea, -1.19, 1.77, .46, .61, .33, .09);
  oval(pass, sea, -1.19, 2.33, .46, .345, .37, .083);
  for (let i = 0; i < 4; i++) {
    const w = [1.24, 1.84, 1.72, 1.01][i];
    box(pass, i === 0 ? sea : '#a6c4d1', w / 2, 2.62 - i * .36, .375, w, .16, .076, .033);
  }
  for (let i = 0; i < 24; i++) box(pass, ink, -1.81 + .11 * i, .86, .37, i % 3 === 0 ? .074 : .033, .32, .04);
  badge(pass, 1.88, .73, .52, .743);
  const desk = group(root, -.64, 0, 1.43);
  for (const x of [-1.36, 1.36]) box(desk, sea, x, .54, 0, .15, 1.08, .93, .06);
  box(desk, '#efb981', 0, 1.105, 0, 3.14, .19, 1.24, .08);
  box(desk, ink, .26, 1.24, 0, 1.16, .08, .76, .027);
  box(desk, '#5685a0', .26, 1.615, .34, 1.16, .76, .08, .04).rotation.x = .17;
  oval(desk, white, .26, 1.63, .39, .09, .09, .025);
  cylinder(desk, gold, -.78, 1.356, .22, .125, .31);
  plants(root, 2.11, 1.7);
  person(root, -.63, .61, gold, .3).scale.setScalar(1.78);
  person(root, -1.68, 2.61, teal, 2.8).scale.setScalar(1.52);
  return bake(root);
}

export function reminders() {
  const root = island();
  const cal = group(root, -.39, .04, -.74);
  cal.rotation.x = -.16;
  box(cal, white, 0, 2.04, 0, 4.52, 4.02, .63, .25);
  box(cal, teal, 0, 3.68, 0, 4.54, 1, .68, .22);
  for (const x of [-1.38, 1.38]) ring(cal, ink, x, 4.15, 0, .478, .097).rotation.y = 1.571;
  for (let i = 0; i < 15; i++) {
    const x = (i % 5 - 2) * .76, y = 2.65 - Math.floor(i / 5) * .8;
    if (i === 6) badge(cal, x, y, .43, .36);
    else box(cal, i === 9 ? gold : '#b3d9d7', x, y, .355, .51, .51, .11, .054);
  }
  const clock = group(root, 1.29, 1.44, 1.32, .31);
  cylinder(clock, sea, 0, 0, 0, 1.38, .56).rotation.x = 1.571;
  cylinder(clock, white, 0, 0, .28, 1.29, .06).rotation.x = 1.571;
  ring(clock, teal, 0, 0, .29, 1.34, .102);
  for (let i = 0; i < 12; i++) {
    const a = Math.PI * i / 6;
    box(clock, sea, Math.sin(a) * 1.08, Math.cos(a) * 1.08, .33, .057, .16, .047).rotation.z = -a;
  }
  box(clock, ink, -.238, .224, .38, .81, .12, .077, .038).rotation.z = -.755;
  box(clock, ink, .293, .315, .4, .98, .098, .077, .038).rotation.z = .82;
  cylinder(clock, gold, 0, 0, .473, .137, .12).rotation.x = 1.571;
  for (const x of [-1, 1]) {
    oval(clock, gold, x * .96, 1.14, 0, .57, .32, .37).rotation.z = -.59 * x;
    oval(clock, ink, x * .82, -1.21, 0, .15, .278, .13).rotation.z = x * .54;
  }
  plants(root, -2.2, 1.04);
  person(root, -1.13, 2.27, gold, 2.24).scale.setScalar(1.34);
  return bake(root);
}
