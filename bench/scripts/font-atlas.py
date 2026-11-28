# Extracts the glyph outlines and kerning that bench/scripts/make-visuals.js needs to draw text as paths, so the README
# SVGs show Inter Tight and JetBrains Mono (the site's fonts, site/app/fonts, OFL-1.1) without loading any font.
# Usage: python bench/scripts/font-atlas.py   (needs fontTools and brotli: pip install fonttools brotli)
# Output: bench/scripts/glyphs.json. Rerun only when the fonts, the weights or the character set change.
import json
import os

from fontTools.pens.basePen import BasePen
from fontTools.ttLib import TTFont
from fontTools.varLib import instancer

ROOT = os.path.join(os.path.dirname(__file__), '..', '..')
FONTS = {
    'sans': ('site/app/fonts/inter-tight-latin-wght-normal.woff2', [400, 500, 600, 700]),
    'mono': ('site/app/fonts/jetbrains-mono-latin-wght-normal.woff2', [400, 600]),
}
CHARS = [chr(c) for c in range(32, 127)] + list('·×−…é')


class CompactPen(BasePen):
    """Relative SVG path in font units, y flipped (SVG y grows downward), integers."""

    def __init__(self, glyphset):
        super().__init__(glyphset)
        self.parts = []
        self.cur = (0, 0)
        self.start = (0, 0)

    def _rel(self, *pts):
        out = []
        cx, cy = self.cur
        for x, y in pts:
            out.append(f'{round(x - cx)} {round(-(y - cy))}')
        return ' '.join(out)

    def _moveTo(self, p):
        self.parts.append('m' + self._rel(p) if self.parts else 'M' + f'{round(p[0])} {round(-p[1])}')
        self.cur = (round(p[0]), round(p[1]))
        self.start = self.cur

    def _lineTo(self, p):
        self.parts.append('l' + self._rel(p))
        self.cur = (round(self.cur[0] + round(p[0] - self.cur[0])), round(self.cur[1] + round(p[1] - self.cur[1])))

    def _qCurveToOne(self, p1, p2):
        rel = self._rel(p1, p2)
        self.parts.append('q' + rel)
        self.cur = (self.cur[0] + round(p2[0] - self.cur[0]), self.cur[1] + round(p2[1] - self.cur[1]))

    def _curveToOne(self, p1, p2, p3):
        self.parts.append('c' + self._rel(p1, p2, p3))
        self.cur = (self.cur[0] + round(p3[0] - self.cur[0]), self.cur[1] + round(p3[1] - self.cur[1]))

    def _closePath(self):
        self.parts.append('z')
        self.cur = self.start

    def d(self):
        return ''.join(self.parts).replace(' -', '-')


def kerning(font, cmap, chars):
    """Pair adjustments of the 'kern' feature (PairPos formats 1 and 2), for the pairs of chars only."""
    gpos = font['GPOS'].table
    idx = {fr.FeatureTag: [] for fr in gpos.FeatureList.FeatureRecord}
    for fr in gpos.FeatureList.FeatureRecord:
        idx[fr.FeatureTag] += fr.Feature.LookupListIndex
    glyph_to_char = {}
    for ch in chars:
        g = cmap.get(ord(ch))
        if g:
            glyph_to_char.setdefault(g, []).append(ch)
    pairs = {}

    def add(g1, g2, v):
        if not v:
            return
        for a in glyph_to_char.get(g1, []):
            for b in glyph_to_char.get(g2, []):
                pairs.setdefault(a + b, v)

    for li in sorted(set(idx.get('kern', []))):
        lookup = gpos.LookupList.Lookup[li]
        subs = lookup.SubTable
        if lookup.LookupType == 9:
            subs = [s.ExtSubTable for s in subs]
        for st in subs:
            if getattr(st, 'Format', None) == 1 and hasattr(st, 'PairSet'):
                for g1, ps in zip(st.Coverage.glyphs, st.PairSet):
                    if g1 not in glyph_to_char:
                        continue
                    for pvr in ps.PairValueRecord:
                        v = getattr(pvr.Value1, 'XAdvance', 0) if pvr.Value1 else 0
                        add(g1, pvr.SecondGlyph, v)
            elif getattr(st, 'Format', None) == 2 and hasattr(st, 'Class1Record'):
                c1 = st.ClassDef1.classDefs
                c2 = st.ClassDef2.classDefs
                for g1 in st.Coverage.glyphs:
                    if g1 not in glyph_to_char:
                        continue
                    rec = st.Class1Record[c1.get(g1, 0)]
                    for g2 in glyph_to_char:
                        v1 = rec.Class2Record[c2.get(g2, 0)].Value1
                        add(g1, g2, getattr(v1, 'XAdvance', 0) if v1 else 0)
    return pairs


def main():
    atlas = {'source': 'site/app/fonts (OFL-1.1), extracted by bench/scripts/font-atlas.py', 'fonts': {}}
    for family, (rel, weights) in FONTS.items():
        for w in weights:
            font = instancer.instantiateVariableFont(TTFont(os.path.join(ROOT, rel)), {'wght': w})
            cmap = font.getBestCmap()
            gs = font.getGlyphSet()
            glyphs = {}
            for ch in CHARS:
                name = cmap.get(ord(ch))
                if not name:
                    continue
                pen = CompactPen(gs)
                gs[name].draw(pen)
                glyphs[ch] = [font['hmtx'][name][0], pen.d()]
            atlas['fonts'][f'{family}-{w}'] = {
                'upm': font['head'].unitsPerEm,
                'cap': font['OS/2'].sCapHeight,
                'x': font['OS/2'].sxHeight,
                'glyphs': glyphs,
                'kern': kerning(font, cmap, CHARS),
            }
    out = os.path.join(os.path.dirname(__file__), 'glyphs.json')
    with open(out, 'w', encoding='utf-8') as f:
        json.dump(atlas, f, ensure_ascii=False, separators=(',', ':'))
    print(out, os.path.getsize(out), 'bytes')


main()
