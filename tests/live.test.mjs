import test from 'node:test';
import assert from 'node:assert/strict';
import { createTracker, findPosition } from '../js/live.js';
import { sample, pathLength } from '../js/geo.js';

const out = Array.from({ length: 41 }, (_, i) => [2 + i / 1000, 48 + Math.sin(i / 5) / 500]);
const retour = { coords: [...out, ...[...out].reverse().slice(1)] };
const loop = { coords: Array.from({ length: 61 }, (_, i) => [2 + Math.cos((i * Math.PI) / 30) / 100, 48 + Math.sin((i * Math.PI) / 30) / 150]) };
const noise = (i, m) => (Math.sin(i * 12.9898) * m) / 111000;

for (const [name, route] of [['aller-retour', retour], ['boucle', loop]]) {
  test(`suivi ${name} : l'avancement monte régulièrement jusqu'à l'arrivée`, () => {
    const t = createTracker(route);
    const total = pathLength(route.coords);
    let r;
    sample(route.coords, 12).forEach((p, i) => {
      r = t.update([p[0] + noise(i, 5), p[1] + noise(i + 7, 5)], 8);
      assert.ok(Math.abs(r.at - i * 12) < 45, `à ${i * 12} m, le suivi dit ${r.at | 0}`);
      assert.equal(r.off, 0);
      if (i * 12 < total - 80) assert.equal(r.arrived, false);
    });
    assert.ok(r.arrived);
    assert.ok(Math.abs(r.walked - total) / total < 0.12, `${r.walked} / ${total}`);
  });
}

test('écart signalé après 3 positions, puis levé au retour sur le tracé', () => {
  const t = createTracker(retour);
  sample(out, 12).slice(0, 20).forEach((p) => t.update(p, 5));
  const away = out[4];
  const far = [away[0], away[1] + 0.003];
  assert.equal(t.update(far, 5).off, 0);
  t.update(far, 5);
  assert.ok(t.update(far, 5).off > 100);
  assert.equal(t.update(out[5], 5).off, 0);
});

const chip = (watch, once) => ({ watchPosition: (ok, no) => { watch(ok, no); return 7; }, getCurrentPosition: once, clearWatch(id) { this.cleared = id; } });
const at = (accuracy) => ({ coords: { longitude: 2, latitude: 48, accuracy } });

test('position : la réponse approchée est affinée par le GPS', async () => {
  const geo = chip((ok) => setTimeout(ok, 30, at(8)), (ok) => setTimeout(ok, 10, at(900)));
  const seen = [];
  assert.equal((await findPosition({ geo, onFix: (p) => seen.push(p.coords.accuracy) })).coords.accuracy, 8);
  assert.deepEqual(seen, [900, 8]);
  assert.equal(geo.cleared, 7);
});

test('position : un échec passager n’arrête pas la recherche', async () => {
  const geo = chip((ok, no) => { setTimeout(no, 5, { code: 2 }); setTimeout(ok, 60, at(12)); }, (ok, no) => setTimeout(no, 5, { code: 3 }));
  assert.equal((await findPosition({ geo })).coords.accuracy, 12);
});

test('position : approchée si rien de mieux, refus immédiat, échec avec sa cause', async () => {
  const none = () => {};
  assert.equal((await findPosition({ geo: chip(none, (ok) => ok(at(700))), settle: 30 })).coords.accuracy, 700);
  await assert.rejects(findPosition({ geo: chip(() => assert.fail('une seule demande'), (ok, no) => no({ code: 1 })) }), (e) => e.code === 1);
  await assert.rejects(findPosition({ geo: chip((ok, no) => no({ code: 2 }), (ok, no) => no({ code: 3 })), patience: 30 }), (e) => e.code === 2);
});

test('un saut du GPS ne compte pas dans la distance parcourue', () => {
  const t = createTracker(retour);
  t.update([2, 48], 5, 0);
  t.update([2.1, 48.1], 5, 2000);
  assert.equal(t.state().walked, 0);
});

test('sortie reprise après fermeture : l’avancement est conservé', () => {
  const t = createTracker(retour);
  sample(out, 12).slice(0, 30).forEach((p) => t.update(p, 5));
  const again = createTracker(retour, t.state());
  assert.ok(Math.abs(again.update(sample(out, 12)[31], 5).at - 31 * 12) < 20);
});
