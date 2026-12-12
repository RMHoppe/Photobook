# Fonts

Noto Sans Regular, Bold, Italic, and Bold Italic: the editor's default text
font and the fallback for every font family without a font file. `fonts.ts`
registers them with the canvas (FontFace API) and the Rust font registry at
startup; PDF export embeds them (subset to the glyphs used).

- Source: [notofonts/latin-greek-cyrillic](https://github.com/notofonts/latin-greek-cyrillic),
  release `NotoSans-v2.015`, files `NotoSans/unhinted/ttf/NotoSans-*.ttf` from
  `NotoSans-v2.015.zip`.
- Licence: SIL Open Font License 1.1, see `OFL.txt` (copied from the release).
  The licence declares no Reserved Font Name.
- Subset with fontTools `pyftsubset` 4.69.1 to keep the files small:

  ```
  pyftsubset NotoSans-<Style>.ttf --output-file=NotoSans-<Style>.ttf \
    --unicodes="U+0000-024F,U+0250-02FF,U+0300-036F,U+0370-03FF,U+0400-052F,U+1E00-1EFF,U+2000-206F,U+2070-209F,U+20A0-20CF,U+2100-218F,U+2190-21FF,U+2200-22FF,U+25A0-25FF,U+2600-26FF,U+FB00-FB06,U+FEFF,U+FFFD" \
    --layout-features=kern --notdef-outline --name-IDs='*' --name-languages='*' --drop-tables+=DSIG
  ```

  This keeps Basic Latin, Latin-1, Latin Extended-A, -B, and Additional, IPA,
  spacing and combining diacritics, Greek, Cyrillic (with Supplement), general
  punctuation, super- and subscripts, currency symbols (incl. €), letterlike
  symbols, number forms, and whatever arrows, maths operators, shapes, and
  symbols the font covers in those blocks (Noto Sans itself has few).
- Only the `kern` layout feature is kept. The Rust text layout applies GPOS
  pair kerning but no glyph substitution, so dropping `liga`, `ccmp`, and
  similar features makes the browser shape the bundled font exactly as Rust
  measures it.
