import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect,it } from "vitest";

import { main } from "../src/cli.js";
import { MIDIInstrument, TmdMIDIGenerator } from "../src/exporters/midi.js";
import { TmdUSTError, TmdUSTGenerator } from "../src/exporters/ust.js";
import { TmdPlaybackRenderer } from "../src/playback/index.js";
import { TmdParser } from "../src/syntax/index.js";

describe("TmdUSTGenerator (UTAU .ust Export)", () => {
  const sampleTmd = `::SCORE::
** UTAU Test Song **
!= 120
?= C
<4/4>

verse:Vocal@|0|{
    <4*>
    | 1 2 3 4 |
    | [C] - - - |
}
-> verse ->#
`;

  it("generates standard UTAU [#SETTING] header with tempo and metadata", () => {
    const sheet = TmdParser.parse(sampleTmd)!;
    const ust = TmdUSTGenerator.generateUST(sheet);

    expect(ust).toContain("[#SETTING]");
    expect(ust).toContain("Tempo=120.00");
    expect(ust).toContain("Tracks=1");
    expect(ust).toContain("ProjectName=UTAU Test Song");
    expect(ust).toContain("Mode2=True");
    expect(ust).toContain("Charset=UTF-8");
  });

  it("validates custom ticks-per-quarter values before generating UST", () => {
    const sheet = TmdParser.parse(sampleTmd)!;
    const ust = TmdUSTGenerator.generateUST(sheet, "Vocal", { ticksPerQuarter: 960 });
    expect(ust).toContain("Length=960");

    for (const ticksPerQuarter of [0, -1, 480.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => TmdUSTGenerator.generateUST(sheet, "Vocal", { ticksPerQuarter })).toThrow(
        TmdUSTError
      );
    }
  });

  it("recovers the intended attack tick after notes with a one-tick minimum", () => {
    const sheet = TmdParser.parse(`::SCORE::
** Coarse UST Ticks **
!= 120
?= C
<4/4>

verse:Vocal@|0|{
    <16*>
    | 1 2 3 - - - - - - - - - 4 - - - |
}
-> verse ->#
`)!;

    const ust = TmdUSTGenerator.generateUST(sheet, "Vocal", { ticksPerQuarter: 1 });
    let attack = 0;
    const notes = [];
    for (const [, length, lyric, pitch] of ust.matchAll(/^Length=(\d+)\r?\nLyric=([^\r\n]+)\r?\nNoteNum=(\d+)/gm)) {
      if (lyric !== "R") notes.push({ attack, pitch: Number(pitch) });
      attack += Number(length);
    }
    expect(notes).toEqual([
      { attack: 0, pitch: 60 },
      { attack: 1, pitch: 62 },
      { attack: 2, pitch: 64 },
      { attack: 3, pitch: 65 },
    ]);
    expect(attack).toBe(4);
  });

  it("renders note events with Length, Lyric, NoteNum, and default parameters", () => {
    const sheet = TmdParser.parse(sampleTmd)!;
    const ust = TmdUSTGenerator.generateUST(sheet, "Vocal", {
      lyrics: ["do", "re", "mi", "fa"],
    });

    // PPQ = 480 (quarter note = 480 ticks)
    // Note 1: degree 1 in C4 = MIDI 60
    expect(ust).toContain("[#0000]");
    expect(ust).toContain("Length=480");
    expect(ust).toContain("Lyric=do");
    expect(ust).toContain("NoteNum=60");

    // Note 2: degree 2 in C4 = MIDI 62
    expect(ust).toContain("[#0001]");
    expect(ust).toContain("Length=480");
    expect(ust).toContain("Lyric=re");
    expect(ust).toContain("NoteNum=62");

    // Note 3: degree 3 in C4 = MIDI 64
    expect(ust).toContain("[#0002]");
    expect(ust).toContain("Lyric=mi");
    expect(ust).toContain("NoteNum=64");

    // Note 4: degree 4 in C4 = MIDI 65
    expect(ust).toContain("[#0003]");
    expect(ust).toContain("Lyric=fa");
    expect(ust).toContain("NoteNum=65");

    expect(ust).toContain("[#TRACKEND]");
  });

  it("handles rests and timeline gaps with Lyric=R", () => {
    const tmdWithGaps = `::SCORE::
** Gap Song **
!= 120
?= C
<4/4>

melody:Vocal@|+1|{
    <4*>
    0 1 0 2
}
-> melody ->#
`;
    const sheet = TmdParser.parse(tmdWithGaps)!;
    const ust = TmdUSTGenerator.generateUST(sheet);

    // Initial 1-bar offset (@|+1| = 4 quarter notes = 1920 ticks gap)
    expect(ust).toContain("Lyric=R");
    expect(ust).toContain("NoteNum=60");
    expect(ust).toContain("[#TRACKEND]");
  });

  it("handles dynamic tempo changes on notes", () => {
    const tmdTempo = `::SCORE::
** Tempo Accel **
!= 100
?= C
<4/4>

part1:Vocal@|0|{
    <4*>
    | 1 - - - |
    {!= 120}
    | 2 - - - |
}
-> part1 ->#
`;
    const sheet = TmdParser.parse(tmdTempo)!;
    const ust = TmdUSTGenerator.generateUST(sheet);

    expect(ust).toContain("Tempo=100.00");
    expect(ust).toContain("Tempo=120.00");
  });

  it.each([
    { tail: "0", duration: 960 },
    { tail: "-", duration: 1440 },
  ])("matches MIDI note starts across pickup overlaps with trailing $tail", ({ tail, duration }) => {
    const sheet = TmdParser.parse(`::SCORE::
** Pickup Repeat **
!= 96
?= D
<3/4>

Song:Piano@|-1|{
    <4*>
    | 0 0 1 | 3 5 3 | 1 - ${tail} |
    L1| 0 0 來 | 汝 小 生 | 族 - ${tail} |
    L2| 0 0 來 | 汝 小 生 | 國 - ${tail} |
    L3| 0 0 來 | 汝 小 生 | 家 - ${tail} |
}
-> Song[L1] -> Song[L2] -> Song[L3] ->#
`)!;
    const timeline = TmdPlaybackRenderer.render(sheet, "Piano");
    const midiStarts = TmdMIDIGenerator.instrumentEvents(
      timeline, "Piano", MIDIInstrument.resolve("Piano"), 0, 480
    ).filter(({ message }) => message.type === "noteOn").map(({ tick }) => tick);
    expect(midiStarts).toEqual([
      960, 1440, 1920, 2400, 2880,
      3840, 4320, 4800, 5280, 5760,
      6720, 7200, 7680, 8160, 8640,
    ]);

    const ust = TmdUSTGenerator.generateUST(sheet, "Piano");
    let tick = 0;
    const notes = [];
    for (const [, length, lyric] of ust.matchAll(/^Length=(\d+)\r?\nLyric=([^\r\n]+)/gm)) {
      if (lyric !== "R") notes.push({ tick, lyric, length: Number(length) });
      tick += Number(length);
    }
    expect(notes.map((note) => note.lyric)).toEqual([
      "來", "汝", "小", "生", "族",
      "來", "汝", "小", "生", "國",
      "來", "汝", "小", "生", "家",
    ]);
    expect(notes.map((note) => note.tick)).toEqual(midiStarts);
    expect([notes[4].length, notes[9].length, notes[14].length]).toEqual([960, 960, duration]);
    expect(tick).toBe(10080);
  });

  it("supports CLI export with -u, --ust-output", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tmd-ust-test-"));
    const tmpInput = path.join(tmpDir, "test.tmd");
    const tmpOutput = path.join(tmpDir, "test.ust");

    fs.writeFileSync(tmpInput, sampleTmd, "utf-8");

    try {
      const exitCode = main([tmpInput, "-u", tmpOutput]);
      expect(exitCode).toBe(0);
      expect(fs.existsSync(tmpOutput)).toBe(true);

      const content = fs.readFileSync(tmpOutput, "utf-8");
      expect(content).toContain("[#SETTING]");
      expect(content).toContain("ProjectName=UTAU Test Song");
      expect(content).toContain("[#TRACKEND]");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("handles monophonic degradation for multi-notes in UST export", () => {
    const multiNoteTmd = `::SCORE::
** Multi-Note Vocal **
!= 120
?= C
<4/4>

verse:Vocal@|0|{
    <4*>
    1+3 2 0 0
}
-> verse ->#
`;
    const sheet = TmdParser.parse(multiNoteTmd)!;
    const ust = TmdUSTGenerator.generateUST(sheet);

    // 1+3 (C4=60, E4=64) should pick the highest pitch (64) without creating overlapping notes at the same position
    expect(ust).toContain("NoteNum=64");
    // Ensure there are no duplicate notes at [#0000]
    const noteHeaders = (ust.match(/\[#\d{4}\]/g) || []);
    // note 0: 1+3 (64), note 1: 2 (62), note 2: 0 (rest), note 3: 0 (rest)
    expect(noteHeaders.length).toBe(4);
  });
});
