import { SheetInstrumentHelper } from "../domain/index.js";
import { TmdPlaybackRenderer } from "../playback/index.js";
import { Sheet } from "../syntax/index.js";
import { TmdMIDIGenerator } from "./midi.js";

/** Options for configuring UTAU .ust exports. */
export interface USTExportOptions {
  /** Title of the project. If empty, falls back to the sheet's name. */
  projectName?: string;
  /** Voice directory path to embed in UST settings. */
  voiceDir?: string;
  /** Default lyric to use if none is provided for a note. */
  defaultLyric?: string;
  /** Optional sequence of lyrics to apply to consecutive notes. */
  lyrics?: string[];
  /** Ticks per quarter note (standard UTAU PPQ is 480). */
  ticksPerQuarter?: number;
}

export class TmdUSTError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TmdUSTError";
  }
}

/**
 * Exporter for UTAU sequence text (.ust) format, fully compatible with
 * original UTAU and modern cross-platform OpenUtau.
 */
export class TmdUSTGenerator {
  /**
   * Generates a .ust formatted string from a parsed TMD Sheet.
   */
  public static generateUST(
    sheet: Sheet,
    targetInstrument?: string,
    options: USTExportOptions = {}
  ): string {
    const selectedInstrument = this.resolveTargetInstrument(sheet, targetInstrument);
    const timeline = TmdPlaybackRenderer.render(sheet, selectedInstrument);

    const initialTempo = sheet.speed > 0 ? sheet.speed : 120.0;
    const title =
      options.projectName && options.projectName.length > 0
        ? options.projectName
        : sheet.name && sheet.name.length > 0
        ? sheet.name
        : "TMD UTAU Score";
    const voiceDir = options.voiceDir || "";
    const defaultLyric = options.defaultLyric || "a";
    const lyrics = options.lyrics || [];
    const ticksPerQuarter = options.ticksPerQuarter ?? 480;
    if (!Number.isInteger(ticksPerQuarter) || ticksPerQuarter < 1 || ticksPerQuarter > 0x7fff) {
      throw new TmdUSTError("ticksPerQuarter must be an integer between 1 and 32767");
    }

    const lines: string[] = [
      "[#SETTING]",
      `Tempo=${initialTempo.toFixed(2)}`,
      "Tracks=1",
      `ProjectName=${title}`,
      `VoiceDir=${voiceDir}`,
      "OutFile=",
      "CacheDir=",
      "Tool1=",
      "Tool2=",
      "Mode2=True",
      "Charset=UTF-8",
      "",
    ];

    let currentTick = 0;
    let currentTempo = initialTempo;
    let noteIndex = 0;
    let lyricIndex = 0;

    const toTick = (position: number) => Math.round(position * ticksPerQuarter);
    const monophonic = TmdPlaybackRenderer.monophonicEvents(timeline)
      .filter((event) => event.content.type === "note")
      .map((event) => ({ ...event }));
    // Rests from adjacent stanzas can overlap each other or a sounding note.
    // Keep their boundaries and emit only the still-uncovered silence.
    const restBoundaries = timeline.events.flatMap((event) => {
      if (event.content.type === "note") return [];
      const start = toTick(event.position);
      return event.content.type === "rest" ? [start, toTick(event.position + event.duration)] : [start];
    }).sort((a, b) => a - b);
    const mergedEvents: typeof monophonic = [];
    for (const event of monophonic) {
      if (
        event.content.type === "note" &&
        event.lyric?.kind === "tie" &&
        mergedEvents.length > 0
      ) {
        const prev = mergedEvents[mergedEvents.length - 1];
        if (
          prev.content.type === "note" &&
          Math.abs(prev.position + prev.duration - event.position) < 1e-6 &&
          Math.abs(prev.state.tempo - event.state.tempo) <= 0.001 &&
          TmdMIDIGenerator.noteToMIDIPitch(prev.content.note, prev.state.keyOffset) ===
            TmdMIDIGenerator.noteToMIDIPitch(event.content.note, event.state.keyOffset)
        ) {
          prev.duration += event.duration;
          continue;
        }
      }
      mergedEvents.push(event);
    }

    function emitRestUntil(endTick: number): void {
      if (endTick <= currentTick) return;
      lines.push(...TmdUSTGenerator.formatRestNote(noteIndex, endTick - currentTick));
      noteIndex += 1;
      currentTick = endTick;
    }

    let restIndex = 0;
    for (const [index, event] of mergedEvents.entries()) {
      if (event.content.type === "note") {
        const startTick = toTick(event.position);
        while (restIndex < restBoundaries.length && restBoundaries[restIndex] <= startTick) {
          emitRestUntil(restBoundaries[restIndex++]);
        }
        emitRestUntil(startTick);
        // UST has a single voice. End a sustain at the next attack when they overlap.
        const next = mergedEvents[index + 1];
        const end = next ? Math.min(event.position + event.duration, next.position) : event.position + event.duration;
        // A minimum-length note can push the serialized cursor past the nominal attack.
        const endTick = Math.max(currentTick + 1, toTick(end));
        const ticks = endTick - currentTick;
        const pitch = TmdMIDIGenerator.noteToMIDIPitch(event.content.note, event.state.keyOffset);
        const lyric =
          lyricIndex < lyrics.length
            ? lyrics[lyricIndex++]
            : event.lyric?.kind === "syllable" && event.lyric.cleanWord.length > 0
            ? event.lyric.cleanWord
            : event.lyric?.kind === "tie"
            ? "-"
            : defaultLyric;

        const noteLines: string[] = [
          `[#${String(noteIndex).padStart(4, "0")}]`,
          `Length=${ticks}`,
          `Lyric=${lyric}`,
          `NoteNum=${pitch}`,
          "PreUtterance=",
          "Intensity=100",
          "Modulation=0",
        ];

        if (Math.abs(event.state.tempo - currentTempo) > 0.001) {
          noteLines.push(`Tempo=${event.state.tempo.toFixed(2)}`);
          currentTempo = event.state.tempo;
        }

        noteLines.push("");
        lines.push(...noteLines);
        noteIndex += 1;
        currentTick = endTick;
      }
    }
    while (restIndex < restBoundaries.length) {
      emitRestUntil(restBoundaries[restIndex++]);
    }

    lines.push("[#TRACKEND]", "");
    return lines.join("\r\n");
  }

  private static formatRestNote(index: number, ticks: number): string[] {
    return [
      `[#${String(index).padStart(4, "0")}]`,
      `Length=${ticks}`,
      "Lyric=R",
      "NoteNum=60",
      "PreUtterance=",
      "",
    ];
  }

  public static resolveTargetInstrument(sheet: Sheet, requested?: string): string {
    return SheetInstrumentHelper.resolveVocalInstrument(sheet, requested);
  }
}
