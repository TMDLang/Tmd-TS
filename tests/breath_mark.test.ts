import { StringStream } from "@codemirror/language";
import { describe, expect, it } from "vitest";

import {
  TmdABCGenerator,
  TmdBrailleGenerator,
  TmdChordProGenerator,
  TmdLilyPondGenerator,
  TmdMIDIGenerator,
  TmdMusicXMLGenerator,
  TmdReaperGenerator,
  TmdUSTGenerator,
  TmdVSQGenerator,
  TmdVSQXGenerator,
} from "../src/exporters/index.js";
import { TmdLSPCompletionEngine } from "../src/lsp/completion.js";
import { TmdMacroEvaluator, TmdMeasureRenderer, TmdPlaybackRenderer } from "../src/playback/index.js";
import { TmdRefactor } from "../src/refactoring/index.js";
import { formatSheet, TmdParser } from "../src/syntax/index.js";
import { TmdMeasureChecker, TmdScoreValidator } from "../src/validation/index.js";
import { tmdStreamParser } from "../web/src/syntax.js";

function tokenizeLineWithCodeMirror(line: string): Array<{ text: string; token: string | null }> {
  const state = tmdStreamParser.startState();
  const stream = new StringStream(line, 4, 2);
  const tokens: Array<{ text: string; token: string | null }> = [];
  while (!stream.eol()) {
    stream.start = stream.pos;
    const tok = tmdStreamParser.token(stream, state);
    tokens.push({ text: stream.current(), token: tok });
  }
  return tokens;
}

describe("TMD Breath Mark ({v}) — Lexer & Parser", () => {
  it("parses {v} in musical measures, UnitGroup, and compact digit sequences", () => {
    const score = `::SCORE::
** Breath Test **
!= 120
?= C
<4/4>

verse:Vocal@|{
    <4*>
    | 1 2 {v} 3 4 |
    | 12{v}34 |
    | (1 2 {v} 3 4) 5 6 7 |
    | (1 2 {v} 3)%(--) 4 5 |
}

-> verse ->#
`;
    const sheet = TmdParser.parseThrowing(score);
    expect(sheet.entries).toHaveLength(1);
    const sec = sheet.entries[0].sections[0];
    const breathDirs = sec.directives.filter((d) => d.kind.type === "breathMark");
    expect(breathDirs).toHaveLength(4);
    expect(breathDirs[0].position).toBeCloseTo(2, 6);
    expect(breathDirs[1].position).toBeCloseTo(6, 6);
    expect(breathDirs[2].position).toBeCloseTo(8.5, 6);
    expect(breathDirs[3].position).toBeCloseTo(12 + 4 / 3, 6);

    // Measure beat checker should treat {v} as zero-duration
    expect(TmdMeasureChecker.check(score)).toHaveLength(0);
  });

  it("permits {v} inside abstract prototypes and preserves it through macro expansion", () => {
    const score = `::SCORE::
** Macro Breath **
!= 120
?= C
<4/4>

Theme {
    <4*>
    | 1 2 {v} 3 4 |
}

-> (play (transpose Theme 2) Vocal) ->#
`;
    const sheet = TmdParser.parseThrowing(score);
    const expanded = TmdMacroEvaluator.expandThrowing(sheet);
    const vocalEntry = expanded.entries.find((e) => e.assignment === "Vocal");
    expect(vocalEntry).toBeDefined();
    const breathDirs = vocalEntry!.sections[0].directives.filter((d) => d.kind.type === "breathMark");
    expect(breathDirs).toHaveLength(1);
    expect(breathDirs[0].position).toBeCloseTo(2, 6);
  });

  it("strictly rejects uppercase {V} and inner whitespace { v }, {v }, { v}", () => {
    for (const bad of ["{V}", "{ v }", "{v }", "{ v}"]) {
      const score = `::SCORE::
!= 120
?= C
<4/4>

a:Vocal@|{
    <4*>
    | 1 2 ${bad} 3 4 |
}

-> a ->#
`;
      expect(() => TmdParser.parseThrowing(score)).toThrow();
    }
  });

  it("forbids {v} in score headers and playback flow", () => {
    const inHeader = `::SCORE::
{v}
!= 120
?= C
<4/4>

a:Vocal@|{
    <4*>
    | 1 2 3 4 |
}

-> a ->#
`;
    expect(() => TmdParser.parseThrowing(inHeader)).toThrow();

    const inPlayback = `::SCORE::
!= 120
?= C
<4/4>

a:Vocal@|{
    <4*>
    | 1 2 3 4 |
}

-> a -> {v} -> a ->#
`;
    expect(() => TmdParser.parseThrowing(inPlayback)).toThrow();
  });

  it("does not consume lyric slots in 1:1 lyric parity", () => {
    const score = `::SCORE::
!= 120
?= C
<4/4>

verse:Vocal@|{
    <4*>
    | 1 2 {v} 3 4 |
    L| 你 好 嗎 喔 |
}

-> verse ->#
`;
    const diagnostics = TmdScoreValidator.validate(score);
    expect(diagnostics).toHaveLength(0);
  });
});

describe("TMD Breath Mark ({v}) — Playback Timeline & Measure Renderer", () => {
  it("is strictly notation-only and does not alter MIDI or playback timing", () => {
    const withoutBreath = `::SCORE::
!= 120
?= C
<4/4>

verse:Vocal@|{
    <4*>
    | 1 2 3 4 | 5 6 7 1^ |
}

-> verse ->#
`;
    const withBreath = `::SCORE::
!= 120
?= C
<4/4>

verse:Vocal@|{
    <4*>
    | 1 2 {v} 3 4 | {v} 5 6 {v} 7 1^ |
}

-> verse ->#
`;
    const sheetA = TmdParser.parseThrowing(withoutBreath);
    const sheetB = TmdParser.parseThrowing(withBreath);
    const tlA = TmdPlaybackRenderer.render(sheetA, "Vocal");
    const tlB = TmdPlaybackRenderer.render(sheetB, "Vocal");

    expect(tlB.duration).toBeCloseTo(tlA.duration, 6);
    expect(tlB.events).toEqual(tlA.events);
    expect(tlB.directives.filter((d) => d.kind.type === "breathMark")).toHaveLength(3);

    const midiA = TmdMIDIGenerator.generateMIDI(sheetA);
    const midiB = TmdMIDIGenerator.generateMIDI(sheetB);
    expect(Buffer.from(midiB).equals(Buffer.from(midiA))).toBe(true);
  });

  it("attaches breathMark to preceding sounding note including cross-barline, UnitGroup, multi-note, and collapses duplicates", () => {
    const score = `::SCORE::
!= 120
?= C
<4/4>

verse:Vocal@|{
    <4*>
    | 1 2 {v} {mf} {v} 3 4 | {v} 1+3 {v} 2 3 4 {v} |
}

-> verse ->#
`;
    const sheet = TmdParser.parseThrowing(score);
    const measures = TmdMeasureRenderer.renderMeasures(sheet, "Vocal");
    expect(measures).toHaveLength(2);

    // Measure 0: note 2 (index 1) and note 4 (index 3, from cross-barline {v}) have breathMark
    expect(measures[0].events[0].breathMark).toBeFalsy();
    expect(measures[0].events[1].breathMark).toBe(true);
    expect(measures[0].events[2].breathMark).toBeFalsy();
    expect(measures[0].events[3].breathMark).toBe(true);

    // Measure 1: multi-note 1+3 (offset 0) and final note 4 have breathMark
    const m1Offset0 = measures[1].events.filter((e) => Math.abs(e.startOffset) < 1e-4);
    expect(m1Offset0.some((e) => e.breathMark)).toBe(true);
    const m1Last = measures[1].events[measures[1].events.length - 1];
    expect(m1Last.breathMark).toBe(true);
  });

  it("ignores breathMark when no preceding sounding melodic note exists and keeps ties unbroken", () => {
    const score = `::SCORE::
!= 120
?= C
<4/4>

verse:Vocal@|{
    <4*>
    | {v} 1 0 {v} 2 0 | 3 {v} - 4 5 |
}

-> verse ->#
`;
    const sheet = TmdParser.parseThrowing(score);
    const measures = TmdMeasureRenderer.renderMeasures(sheet, "Vocal");
    // Measure 0: {v} at start and after rest 0 are both ignored
    expect(measures[0].events.some((e) => e.breathMark)).toBe(false);
    // Measure 1: 3 {v} - remains a single unbroken event of duration 2
    expect(measures[1].events[0].duration).toBeCloseTo(2.0, 6);
  });
});

describe("TMD Breath Mark ({v}) — Validator (Stage 8 & Lyrics)", () => {
  it("emits E-LYRIC-DIRECTIVE when {v} appears in a lyric line", () => {
    const score = `::SCORE::
!= 120
?= C
<4/4>

verse:Vocal@|{
    <4*>
    | 1 2 3 4 |
    L| 你 {v} 好 嗎 喔 |
}

-> verse ->#
`;
    const diags = TmdScoreValidator.validate(score);
    expect(diags.some((d) => d.rule === "E-LYRIC-DIRECTIVE" && d.severity === "error")).toBe(true);
  });

  it("emits W-REDUNDANT-BREATH for consecutive {v} including across {mf} and |", () => {
    const score = `::SCORE::
!= 120
?= C
<4/4>

verse:Vocal@|{
    <4*>
    | 1 {v} {v} 2 {v} {mf} {v} 3 4 {v} | {v} 1 2 3 4 |
}

-> verse ->#
`;
    const diags = TmdScoreValidator.validate(score);
    const redundant = diags.filter((d) => d.rule === "W-REDUNDANT-BREATH");
    expect(redundant).toHaveLength(3);
    expect(redundant.every((d) => d.severity === "warning")).toBe(true);
  });

  it("emits W-BREATH-NO-PRECEDING-NOTE at track start, after rest, on chords, and on percussion", () => {
    const score = `::SCORE::
!= 120
?= C
<4/4>

v:Vocal@|{
    <4*>
    | {v} 1 0 {v} 2 |
}

c:Piano@|{
    <4*>
    | [C] {v} [G] [Am] [F] |
}

d:Drums@|{
    <4*>
    | D S {v} D S |
}

-> v ->#
`;
    const diags = TmdScoreValidator.validate(score);
    const noPrev = diags.filter((d) => d.rule === "W-BREATH-NO-PRECEDING-NOTE");
    expect(noPrev).toHaveLength(4);
    expect(noPrev.every((d) => d.severity === "warning")).toBe(true);
  });

  it("emits W-BREATH-IN-TIE when {v} appears before a continuation tie -", () => {
    const score = `::SCORE::
!= 120
?= C
<4/4>

verse:Vocal@|{
    <4*>
    | 1 {v} - 3 4 | {v} - 2 3 4 |
}

-> verse ->#
`;
    const diags = TmdScoreValidator.validate(score);
    const inTie = diags.filter((d) => d.rule === "W-BREATH-IN-TIE");
    expect(inTie).toHaveLength(2);
    expect(inTie.every((d) => d.severity === "warning")).toBe(true);
  });
});

describe("TMD Breath Mark ({v}) — Formatter", () => {
  it("normalizes spacing and collapses consecutive {v} across directives and barlines idempotently", () => {
    const input = `::SCORE::
!= 120
?= C
<4/4>

verse:Vocal@|{
    <4*>
    12{v}{v}34 | {v} {mf} {v} (1 2{v}{v}3 4) 5 6 7
    | 1 2 3 4 {v} | {v} 1 2 3 4 |
}

-> verse ->#
`;
    const formatted = TmdRefactor.format(input);
    expect(formatted).toContain("| 1 2 {v} 3 4 | {v} {mf} (1 2 {v} 3 4) 5 6 7 |");
    expect(formatted).toContain("| 1 2 3 4 {v} | 1 2 3 4 |");
    // Idempotent
    expect(TmdRefactor.format(formatted)).toBe(formatted);

    // AST formatSheet also formats {v}
    const sheet = TmdParser.parseThrowing(formatted);
    expect(formatSheet(sheet)).toContain("{v}");
  });

  it("preserves {v} inside UnitGroup and subsequent directives in AST formatSheet with and without lyrics", () => {
    const withoutLyrics = `::SCORE::
!= 120
?= C
<4/4>

verse:Vocal@|{
    <4*>
    | (1 2 {v} 3 4) 5 {mf} 6 7 |
}

-> verse ->#
`;
    const outNoLyrics = formatSheet(TmdParser.parseThrowing(withoutLyrics));
    expect(outNoLyrics).toContain("(1 2 {v} 3 4)%(-)");
    expect(outNoLyrics).toContain("5 {mf} 6 7");

    const withLyrics = `::SCORE::
!= 120
?= C
<4/4>

verse:Vocal@|{
    <4*>
    | (1 2 {v} 3 4) 5 {mf} 6 7 |
    L| (a b c d) e f g |
}

-> verse ->#
`;
    const outWithLyrics = formatSheet(TmdParser.parseThrowing(withLyrics));
    expect(outWithLyrics).toContain("(1 2 {v} 3 4)%(-)");
    expect(outWithLyrics).toContain("5 {mf} 6 7");
  });
});

describe("TMD Breath Mark ({v}) — Exporters", () => {
  const validScore = `::SCORE::
** Breath Export **
!= 120
?= C
<4/4>

verse:Vocal@|{
    <4*>
    | 1 2 {v} {v} 3 4 | {v} 1+3 {v} 0 {v} 5 6 |
}

-> verse ->#
`;

  it("exports <notations><articulations><breath-mark/></articulations></notations> in MusicXML without breath-mark-value", () => {
    const sheet = TmdParser.parseThrowing(validScore);
    const xml = TmdMusicXMLGenerator.generateMusicXML(sheet);
    const matches = xml.match(/<breath-mark\/>/g) ?? [];
    // 3 valid breath marks: after note 2, after note 4 (cross-barline), after multi-note 1+3; after rest 0 is ignored
    expect(matches).toHaveLength(3);
    expect(xml).not.toContain("breath-mark-value");
    expect(xml).toContain("<notations><articulations><breath-mark/></articulations></notations>");
  });

  it("exports \\breathe after preceding sounding note/chord in LilyPond", () => {
    const sheet = TmdParser.parseThrowing(validScore);
    const ly = TmdLilyPondGenerator.generateLilyPond(sheet);
    const matches = ly.match(/\\breathe/g) ?? [];
    expect(matches).toHaveLength(3);
    expect(ly).toMatch(/d'4\s+\\breathe/);
    expect(ly).toMatch(/f'4\s+\\breathe/);
    expect(ly).toMatch(/<c' e'>4\s+\\breathe/);
  });

  it("exports !breath! before preceding sounding note/chord token in ABC", () => {
    const sheet = TmdParser.parseThrowing(validScore);
    const abc = TmdABCGenerator.generateABC(sheet);
    const matches = abc.match(/!breath!/g) ?? [];
    expect(matches).toHaveLength(3);
    expect(abc).toMatch(/!breath!D\d*/);
    expect(abc).toMatch(/!breath!F\d*/);
    expect(abc).toMatch(/!breath!\[CE\]\d*/);
  });

  it("ignores or cleanly handles {v} in REAPER, ChordPro, VSQ, VSQX, UST, and Braille exporters", () => {
    const sheet = TmdParser.parseThrowing(validScore);
    expect(() => TmdReaperGenerator.generateRPP(sheet)).not.toThrow();
    expect(() => TmdChordProGenerator.generateChordPro(sheet)).not.toThrow();
    expect(() => TmdVSQGenerator.generateVSQ(sheet)).not.toThrow();
    expect(() => TmdVSQXGenerator.generateVSQX(sheet)).not.toThrow();
    expect(() => TmdUSTGenerator.generateUST(sheet)).not.toThrow();
    expect(() => TmdBrailleGenerator.generateBraille(sheet)).not.toThrow();
  });
});

describe("TMD Breath Mark ({v}) — LSP Auto-Completion", () => {
  it("offers v -> {v} after { in musical measure and as sole directive inside UnitGroup", () => {
    const measureSource = `::SCORE::
verse:Vocal@|{
    <4*>
    | 1 2 {
}`;
    const measureItems = TmdLSPCompletionEngine.complete(measureSource, { line: 3, character: 11 });
    expect(measureItems.some((item) => item.label === "v" && item.insertText === "v}")).toBe(true);

    const measureClosedSource = `::SCORE::
verse:Vocal@|{
    <4*>
    | 1 2 {}
}`;
    const closedItems = TmdLSPCompletionEngine.complete(measureClosedSource, { line: 3, character: 11 });
    expect(closedItems.some((item) => item.label === "v" && item.insertText === "v")).toBe(true);

    const groupSource = `::SCORE::
verse:Vocal@|{
    <4*>
    | (1 2 {
}`;
    const groupItems = TmdLSPCompletionEngine.complete(groupSource, { line: 3, character: 12 });
    expect(groupItems).toHaveLength(1);
    expect(groupItems[0].label).toBe("v");
  });

  it("does NOT offer musical directives (including {v}) inside L| lyric lines or comments", () => {
    const lyricSource = `::SCORE::
verse:Vocal@|{
    <4*>
    | 1 2 3 4 |
    L| 你 {
}`;
    const lyricItems = TmdLSPCompletionEngine.complete(lyricSource, { line: 4, character: 11 });
    expect(lyricItems).toHaveLength(0);

    const commentSource = `::SCORE::
verse:Vocal@|{
    /* {
}`;
    const commentItems = TmdLSPCompletionEngine.complete(commentSource, { line: 2, character: 8 });
    expect(commentItems).toHaveLength(0);
  });
});

describe("TMD Breath Mark ({v}) — Web Studio Syntax Highlighting", () => {
  it("highlights {v} in musical measures, UnitGroup, and compact digits, but not {V} or { v }", () => {
    const mTokens = tokenizeLineWithCodeMirror("| 1 2 {v} 3 4 |");
    expect(mTokens.find((t) => t.text === "{v}")?.token).toBe("operator");

    const cTokens = tokenizeLineWithCodeMirror("| 12{v}34 |");
    expect(cTokens.find((t) => t.text === "{v}")?.token).toBe("operator");

    const gTokens = tokenizeLineWithCodeMirror("| (1 2 {v} 3 4) 5 6 7 |");
    expect(gTokens.find((t) => t.text === "{v}")?.token).toBe("operator");

    const upperTokens = tokenizeLineWithCodeMirror("| 1 2 {V} 3 4 |");
    expect(upperTokens.find((t) => t.text === "{V}")?.token).not.toBe("operator");

    const spaceTokens = tokenizeLineWithCodeMirror("| 1 2 { v } 3 4 |");
    expect(spaceTokens.find((t) => t.text === "{ v }")?.token).not.toBe("operator");
  });

  it("does NOT highlight {v} as a valid musical directive inside L| lyric lines or playback flow", () => {
    const lyricTokens = tokenizeLineWithCodeMirror("L| 你 {v} 好 嗎 |");
    const vInLyric = lyricTokens.find((t) => t.text.includes("{v}"));
    expect(vInLyric?.token).not.toBe("operator");

    const stanzaLyricTokens = tokenizeLineWithCodeMirror("L1| 你 {v} 好 嗎 |");
    const vInStanza = stanzaLyricTokens.find((t) => t.text.includes("{v}"));
    expect(vInStanza?.token).not.toBe("operator");

    const flowTokens = tokenizeLineWithCodeMirror("-> verse -> {v} ->#");
    const vInFlow = flowTokens.find((t) => t.text === "{v}");
    expect(vInFlow?.token).not.toBe("operator");
  });
});

describe("Breath mark review regressions", () => {
  it("only warns on assigned entries, including instantiated prototypes", () => {
    const score = `::SCORE::
!= 120
?= C
<4/4>
Theme {
    <4*>
    | 1 0 {v} 2 3 |
}
Unused {
    <4*>
    | 0 {v} 1 2 3 |
}
-> (play Theme Vocal) ->#
`;
    const warnings = TmdScoreValidator.validate(score).filter(
      (diagnostic) => diagnostic.rule === "W-BREATH-NO-PRECEDING-NOTE",
    );
    expect(warnings.map(({ line, column }) => [line, column])).toEqual([[7, 11]]);
  });

  it.each(["CHORD", "Drums"])("warns on breath marks after notes on %s tracks and omits them from notation", (track) => {
    const score = `::SCORE::
!= 120
?= C
<4/4>
A:${track}@|{
    <4*>
    | 1 {v} 2 3 4 |
}
-> A ->#
`;
    const warnings = TmdScoreValidator.validate(score).filter(
      (diagnostic) => diagnostic.rule === "W-BREATH-NO-PRECEDING-NOTE",
    );
    expect(warnings.map(({ line, column }) => [line, column])).toEqual([[7, 9]]);

    const sheet = TmdParser.parseThrowing(score);
    const measures = TmdMeasureRenderer.renderMeasures(sheet, track);
    expect(measures).toHaveLength(1);
    expect(measures[0].events.map(({ startOffset, duration }) => [startOffset, duration])).toEqual([
      [0, 1], [1, 1], [2, 1], [3, 1],
    ]);
    expect(measures[0].events.filter((event) => event.breathMark)).toEqual([]);
  });

  it("removes the redundant directive-only line while preserving intentional blank lines", () => {
    const input = `::SCORE::
A:Vocal@|{
    <4*>
    | 1 2 3 4 {v} |
    {v}

    | 5 6 7 1^ {v} |
    {v}
    | 1 2 3 4 |
}
-> A ->#
`;
    const formatted = TmdRefactor.format(input);
    expect(formatted).toContain("| 1 2 3 4 {v} |\n\n    | 5 6 7 1^ {v} |\n    | 1 2 3 4 |");
    expect(TmdRefactor.format(formatted)).toBe(formatted);
  });
});

it("skips unused abstract prototypes when playback has no macros", () => {
  const score = `::SCORE::
!= 120
?= C
<4/4>
Unused {
    <4*>
    | 0 {v} 1 2 3 |
}
A:Vocal@|{
    <4*>
    | 1 2 3 4 |
}
-> A ->#
`;
  expect(TmdScoreValidator.validate(score).filter(
    (diagnostic) => diagnostic.rule === "W-BREATH-NO-PRECEDING-NOTE",
  )).toEqual([]);
});

it("uses the same breath completion in the directive list and unit groups", () => {
  expect(TmdLSPCompletionEngine.sectionDirectiveCompletions.filter(
    (item) => item.label === "v",
  )).toHaveLength(1);
  expect(TmdLSPCompletionEngine.sectionDirectiveCompletions.find(
    (item) => item.label === "v",
  )).toBe(TmdLSPCompletionEngine.breathMarkCompletion);
});
