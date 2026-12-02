import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { operatorAccent, trainArt, trainArtShapes } from './train-art.ts';

const parts = (key: Parameters<typeof trainArtShapes>[0]) => trainArtShapes(key).map((s) => s.part);

describe('train card drawing', () => {
  it('a planned class picks its family and says it is only the plan', () => {
    assert.deepEqual(trainArt('800', 'EMU'), { family: 'bimodeIntercity', caption: 'Planned: Class 800. The train running may differ.', alt: 'Drawing of a class 800 train' });
    assert.equal(trainArt('378', 'EMU')!.family, 'metro');
    assert.equal(trainArt('197', 'DMU')!.family, 'dieselUnit');
    assert.equal(trainArt('390', 'EMU')!.family, 'tilting');
  });

  it('with no class, the power type picks a generic drawing and names it', () => {
    assert.equal(trainArt(undefined, 'EMU')!.caption, 'Planned: electric unit. The train running may differ.');
    assert.equal(trainArt(undefined, 'DMU')!.family, 'dieselUnit');
    assert.equal(trainArt(undefined, 'D')!.caption, 'Planned: locomotive-hauled train. The train running may differ.');
    assert.equal(trainArt(undefined, 'E')!.family, 'electricLocomotive');
  });

  it('a class we have no drawing for falls back to its power type, and keeps its number in the caption', () => {
    const art = trainArt('999', 'EMU')!;
    assert.equal(art.family, 'regional');
    assert.equal(art.caption, 'Planned: Class 999. The train running may differ.');
  });

  it('nothing is drawn when the timetable says nothing about the train', () => {
    assert.equal(trainArt(undefined, undefined), null);
    assert.equal(trainArt('800', undefined)!.family, 'bimodeIntercity');
    assert.equal(trainArt(undefined, 'XYZ'), null);
  });

  it('electric trains on overhead wires carry a pantograph; third rail and diesel ones do not, diesels show an engine', () => {
    const roofs = (k: Parameters<typeof trainArtShapes>[0]) => trainArtShapes(k).filter((s) => s.part === 'roof').length;
    assert.equal(roofs('metro'), 1);
    assert.equal(roofs('thirdRailMetro'), 0);
    assert.ok(parts('dieselUnit').includes('underfloor'));
    assert.ok(!parts('metro').includes('underfloor'));
    assert.equal(roofs('bimodeUnit'), 2);
  });

  it('metro trains have three doors a side, regional ones two; a locomotive has none', () => {
    const doors = (k: Parameters<typeof trainArtShapes>[0]) => trainArtShapes(k).filter((s) => s.part === 'door' && s.d.includes('V')).length;
    assert.equal(doors('metro'), 3 * 3);
    assert.equal(doors('regional'), 2 * 3);
    assert.equal(doors('locomotive'), 2 * 2, 'only the two coaches behind it');
  });

  it('every operator gets a steady accent', () => {
    assert.equal(operatorAccent('Great Western Railway'), operatorAccent('Great Western Railway'));
    assert.match(operatorAccent('Southern'), /^#[0-9a-f]{6}$/);
  });
});
