import {
  Beat,
  ChordSymbol,
  clampTempo,
  DEFAULT_INSTRUMENT,
  DEFAULT_TEMPO_BPM,
  DynamicMark,
  effectivePlaybackOrders,
  Entry,
  KeySignature,
  LyricLine,
  LyricSoundingToken,
  MAX_TEMPO_BPM,
  MIN_TEMPO_BPM,
  Note,
  noteToMIDIPitch,
  Playback,
  Section,
  SectionDirective,
  SectionDirectiveKind,
  Sheet,
  Unit,
} from "../syntax/types.js";
import { TmdMacroEvaluator } from "./macro.js";

export type PlaybackContent =
  | { type: "note"; note: Note }
  | { type: "chord"; chord: ChordSymbol }
  | { type: "rest" }
  | { type: "percussion"; pattern: string };

export interface PlaybackState {
  tempo: number;
  keyOffset: number;
  timeSignature: Beat;
  dynamicLevel: DynamicMark;
}

export interface PlaybackTupletMetadata {
  id: number;
  actual: number;
  normal: number;
  writtenDuration: number;
}

export type LyricSyllabic = "single" | "begin" | "middle" | "end";

export interface PlaybackLyric {
  kind: "syllable" | "tie" | "rest";
  text: string;
  rawText: string;
  cleanWord: string;
  syllabic?: LyricSyllabic;
  isHyphenated?: boolean;
  melismaStart?: boolean;
  melismaSlots?: number;
  stanza?: number;
}

export interface PlaybackEvent {
  position: number;
  duration: number;
  content: PlaybackContent;
  state: PlaybackState;
  tuplet?: PlaybackTupletMetadata;
  lyric?: PlaybackLyric;
  stanzaLyrics?: PlaybackLyric[];
}

export interface PlaybackDirectiveEvent {
  position: number;
  kind: SectionDirectiveKind;
  state: PlaybackState;
}

export interface PlaybackTimeline {
  events: PlaybackEvent[];
  directives: PlaybackDirectiveEvent[];
  duration: number;
  assignment?: string;
  track?: PlaybackTrack;
}

export interface PlaybackTrack {
  assignment: string;
  events: PlaybackEvent[];
  directives: PlaybackDirectiveEvent[];
  duration: number;
}

export interface PlaybackValidationIssue {
  sectionName: string;
  assignment: string;
  firstOffset: number;
  secondOffset: number;
  description: string;
}

export interface PlaybackTempoConflict {
  position: number;
  tempos: number[];
}

export interface TmdPlaybackRendererOptions {
  startOrderIndex?: number;
}

export class TmdPlaybackRenderer {
  /**
   * Returns timeline events with simultaneous `note` events collapsed to the highest-pitched note,
   * suitable for monophonic singing-synthesizer exporters (VSQ, VSQX, UST).
   */
  public static monophonicEvents(timeline: PlaybackTimeline): PlaybackEvent[] {
    const result: PlaybackEvent[] = [];
    let i = 0;
    while (i < timeline.events.length) {
      const ev = timeline.events[i];
      if (ev.content.type === "note") {
        let bestEvent = ev;
        let bestPitch = noteToMIDIPitch(ev.content.note, ev.state.keyOffset);
        let j = i + 1;
        while (j < timeline.events.length && Math.abs(timeline.events[j].position - ev.position) < 1e-4) {
          const nextEv = timeline.events[j];
          if (nextEv.content.type === "note") {
            const p = noteToMIDIPitch(nextEv.content.note, nextEv.state.keyOffset);
            if (p > bestPitch) {
              bestPitch = p;
              bestEvent = nextEv;
            }
          }
          j++;
        }
        result.push(bestEvent);
        i = j;
      } else {
        result.push(ev);
        i++;
      }
    }
    return result;
  }

  private static visitOrder(order: Playback, state: PlaybackState): { state: PlaybackState; name?: string; stanza?: number } {
    if (order.type === "relative") {
      const delta = parseInt(order.value.replace("+", ""), 10);
      return Number.isNaN(delta) ? { state } : { state: { ...state, keyOffset: state.keyOffset + delta } };
    }
    if (order.type === "absolute") {
      return { state: { ...state, keyOffset: KeySignature.parse(order.value).semitoneOffset } };
    }
    return order.type === "name" ? { state, name: order.name, stanza: order.stanza } : { state };
  }

  private static ordersFor(sheet: Sheet): Playback[] {
    return effectivePlaybackOrders(sheet);
  }

  public static readonly defaultTempoBPM = DEFAULT_TEMPO_BPM;
  public static readonly minTempoBPM = MIN_TEMPO_BPM;
  public static readonly maxTempoBPM = MAX_TEMPO_BPM;

  public static clampTempo(bpm: number): number {
    return clampTempo(bpm);
  }

  private static initialStateFor(sheet: Sheet): PlaybackState {
    return {
      tempo: sheet.speed > 0 ? clampTempo(sheet.speed) : DEFAULT_TEMPO_BPM,
      keyOffset: sheet.keySignature.semitoneOffset,
      timeSignature: sheet.beat,
      dynamicLevel: "mf"
    };
  }

  public static validateTempoConflicts(inputSheet: Sheet): PlaybackTempoConflict[] {
    const sheet = TmdMacroEvaluator.expandThrowing(inputSheet);
    const assignments = Array.from(new Set(
      sheet.entries
        .map((entry) => entry.assignment)
        .filter((assignment): assignment is string => Boolean(assignment))
    ));
    const directives = assignments.flatMap((assignment) => this.render(sheet, assignment).directives);
    const grouped = new Map<number, PlaybackDirectiveEvent[]>();
    for (const directive of directives) {
      const values = grouped.get(directive.position) ?? [];
      values.push(directive);
      grouped.set(directive.position, values);
    }
    return Array.from(grouped.entries())
      .map(([position, values]) => ({
        position,
        tempos: Array.from(new Set(values.flatMap((value) => value.kind.type === "tempo" ? [value.kind.bpm] : []))).sort((a, b) => a - b)
      }))
      .filter((conflict) => conflict.tempos.length > 1)
      .sort((a, b) => a.position - b.position);
  }

  public static validate(inputSheet: Sheet): PlaybackValidationIssue[] {
    const sheet = TmdMacroEvaluator.expandThrowing(inputSheet);
    const grouped = new Map<string, Entry[]>();
    for (const entry of sheet.entries.filter((paragraph) => paragraph.assignment)) {
      const assignment = entry.assignment!;
      const key = `${entry.name.toLowerCase()}\u0000${assignment.toLowerCase()}`;
      const values = grouped.get(key) ?? [];
      values.push(entry);
      grouped.set(key, values);
    }

    const issues: PlaybackValidationIssue[] = [];
    for (const entries of grouped.values()) {
      for (let i = 0; i < entries.length; i++) {
        for (let j = i + 1; j < entries.length; j++) {
          const first = this.entryRange(entries[i], sheet.beat, sheet);
          const second = this.entryRange(entries[j], sheet.beat, sheet);
          if (Math.max(first.start, second.start) < Math.min(first.end, second.end)) {
            const entry = entries[i];
            const assignment = entry.assignment!;
            issues.push({
              sectionName: entry.name,
              assignment,
              firstOffset: entries[i].start,
              secondOffset: entries[j].start,
              description: `Overlapping entries for assignment ${entry.assignment} in section ${entry.name} at offsets ${entries[i].start} and ${entries[j].start}`
            });
          }
        }
      }
    }
    return issues;
  }

  /**
   * Resolves the initial time signature for an entry, checking the entry's own leading
   * timeSignature directive at position 0 first, then any sibling entry in the same section,
   * and finally falling back to `fallback`.
   */
  public static entryInitialBeat(entry: Entry, sheet: Sheet | undefined, fallback: Beat): Beat {
    const firstSec = entry.sections[0];
    if (firstSec) {
      for (const dir of firstSec.directives) {
        if (dir.position === 0 && dir.kind.type === "timeSignature") {
          return dir.kind.beat;
        }
      }
    }
    if (sheet) {
      for (const sibling of sheet.entries) {
        if (sibling.name !== entry.name) continue;
        const sibSec = sibling.sections[0];
        if (sibSec) {
          for (const dir of sibSec.directives) {
            if (dir.position === 0 && dir.kind.type === "timeSignature") {
              return dir.kind.beat;
            }
          }
        }
      }
    }
    return fallback;
  }

  private static entryRange(entry: Entry, beat: Beat, sheet?: Sheet): { start: number; end: number } {
    const duration = entry.sections.reduce((total, section) => {
      const unitDuration = 4.0 / Math.max(1, section.noteLength);
      return total + section.unitGroups.reduce((sum, group) => sum + Math.max(0, group.length) * unitDuration, 0);
    }, 0);
    const effectiveBeat = this.entryInitialBeat(entry, sheet, beat);
    const start = entry.start * this.measureDuration(effectiveBeat);
    return { start, end: start + duration };
  }

  public static render(
    inputSheet: Sheet,
    instrument: string,
    options?: TmdPlaybackRendererOptions
  ): PlaybackTimeline {
    const sheet = TmdMacroEvaluator.expandThrowing(inputSheet);
    const targetInst = instrument || DEFAULT_INSTRUMENT;
    const paragraphs = sheet.entries.filter((p) => {
      if (p.isPrototype || !p.assignment) return false;
      return (
        p.assignment.toLocaleLowerCase() === targetInst.toLocaleLowerCase() ||
        p.assignment.toLocaleLowerCase() === instrument.toLocaleLowerCase()
      );
    });
    const orders = this.ordersFor(sheet);
    let state = this.initialStateFor(sheet);

    let events: PlaybackEvent[] = [];
    let directives: PlaybackDirectiveEvent[] = [];
    let timelinePosition = 0.0;
    const startIndex = options?.startOrderIndex ?? 0;

    for (let i = 0; i < orders.length; i++) {
      const order = orders[i];
      const visited = this.visitOrder(order, state);
      state = visited.state;
      if (visited.name !== undefined) {
        const matchingParagraphs = paragraphs.filter((p) => p.name === visited.name);
        const paragraphDuration = TmdPlaybackRenderer.durationOf(visited.name, sheet, state.timeSignature);
        if (i < startIndex) {
          // If before startOrderIndex, accumulate directives and key/tempo/meter state from paragraph
          for (const paragraph of matchingParagraphs) {
            const entryBeat = TmdPlaybackRenderer.entryInitialBeat(paragraph, sheet, state.timeSignature);
            const start = timelinePosition + paragraph.start * TmdPlaybackRenderer.measureDuration(entryBeat);
            const minTimeSigPos = paragraph.start < 0 && timelinePosition > 0 ? timelinePosition : start;
            const paragraphState = paragraph.pitchMode === "fixed" ? { ...state, keyOffset: 0 } : state;
            const rendered = TmdPlaybackRenderer.renderParagraph(
              paragraph,
              start,
              paragraphState,
              paragraph.pitchMode === "fixed",
              minTimeSigPos
            );
            state = {
              ...rendered.state,
              keyOffset: paragraph.pitchMode === "fixed" ? state.keyOffset : rendered.state.keyOffset,
              timeSignature: state.timeSignature
            };
          }
          continue;
        }

        if (matchingParagraphs.length === 0) {
          timelinePosition += paragraphDuration;
          continue;
        }

        for (const paragraph of matchingParagraphs) {
          const entryBeat = TmdPlaybackRenderer.entryInitialBeat(paragraph, sheet, state.timeSignature);
          const start = timelinePosition + paragraph.start * TmdPlaybackRenderer.measureDuration(entryBeat);
          const minTimeSigPos = paragraph.start < 0 && timelinePosition > 0 ? timelinePosition : start;
          const paragraphState = paragraph.pitchMode === "fixed" ? { ...state, keyOffset: 0 } : state;
          const rendered = TmdPlaybackRenderer.renderParagraph(
            paragraph,
            start,
            paragraphState,
            paragraph.pitchMode === "fixed",
            minTimeSigPos,
            visited.stanza
          );
          events.push(...rendered.events);
          directives.push(...rendered.directives);
          state = {
            ...rendered.state,
            keyOffset: paragraph.pitchMode === "fixed" ? state.keyOffset : rendered.state.keyOffset,
            timeSignature: state.timeSignature
          };
        }
        timelinePosition += paragraphDuration;
      }
    }

    const minEventPos = events.length > 0 ? Math.min(...events.map((e) => e.position)) : 0.0;
    const minDirPos = directives.length > 0 ? Math.min(...directives.map((d) => d.position)) : 0.0;
    const earliestPosition = Math.min(
      TmdPlaybackRenderer.globalEarliestPosition(sheet),
      minEventPos,
      minDirPos
    );
    const offset = earliestPosition < 0.0 ? -earliestPosition : 0.0;

    const adjustedEvents: PlaybackEvent[] = events.map((e) => ({
      ...e,
      position: e.position + offset
    }));

    const adjustedDirectives: PlaybackDirectiveEvent[] = directives.map((d) => ({
      ...d,
      position: d.position + offset
    }));

    adjustedEvents.sort((a, b) => a.position - b.position);
    adjustedDirectives.sort((a, b) => a.position - b.position);

    // Collapse consecutive breathMark directives at the same musical position
    const deduplicatedDirectives: PlaybackDirectiveEvent[] = [];
    let lastBreathPos: number | undefined;
    for (const dir of adjustedDirectives) {
      if (dir.kind.type === "breathMark") {
        if (lastBreathPos !== undefined && Math.abs(dir.position - lastBreathPos) <= 1e-4) {
          continue;
        }
        lastBreathPos = dir.position;
      }
      deduplicatedDirectives.push(dir);
    }

    const timeline: PlaybackTimeline = {
      events: adjustedEvents,
      directives: deduplicatedDirectives,
      duration: timelinePosition + offset
    };
    if (paragraphs.length > 0 || instrument) {
      timeline.assignment = paragraphs[0]?.assignment || instrument;
      timeline.track = {
        assignment: timeline.assignment,
        events: timeline.events,
        directives: timeline.directives,
        duration: timeline.duration
      };
    }
    return timeline;
  }

  /** Renders a score-level conductor timeline by merging directives in chronological playback order. */
  public static renderConductor(inputSheet: Sheet, options?: TmdPlaybackRendererOptions): PlaybackTimeline {
    const sheet = TmdMacroEvaluator.expandThrowing(inputSheet);
    const instruments = Array.from(new Set(
      sheet.entries.map((p) => p.assignment).filter((assignment): assignment is string => Boolean(assignment && assignment.trim()))
    )).sort();
    const sourceTimelines = instruments.map((instrument) => this.render(sheet, instrument, options));
    const globalMin = this.globalEarliestPosition(sheet);
    const offset = globalMin < 0.0 ? -globalMin : 0.0;

    const orders = this.ordersFor(sheet);
    let cursorState = this.initialStateFor(sheet);
    let timelinePosition = 0.0;
    const startIndex = options?.startOrderIndex ?? 0;
    const orderedDirectives: PlaybackDirectiveEvent[] = [];

    for (let i = 0; i < orders.length; i++) {
      const order = orders[i];
      const visited = this.visitOrder(order, cursorState);
      cursorState = visited.state;
      if (visited.name === undefined) continue;

      const matchingParagraphs = sheet.entries.filter((p) => p.name === visited.name && !p.isPrototype);
      const paragraphDuration = this.durationOf(visited.name, sheet, cursorState.timeSignature);
      if (i < startIndex) {
        for (const paragraph of matchingParagraphs) {
          const entryBeat = this.entryInitialBeat(paragraph, sheet, cursorState.timeSignature);
          const start = timelinePosition + paragraph.start * this.measureDuration(entryBeat);
          const minTimeSigPos = paragraph.start < 0 && timelinePosition > 0 ? timelinePosition : start;
          const paragraphState = paragraph.pitchMode === "fixed" ? { ...cursorState, keyOffset: 0 } : cursorState;
          const rendered = this.renderParagraph(paragraph, start, paragraphState, paragraph.pitchMode === "fixed", minTimeSigPos);
          cursorState = {
            ...rendered.state,
            keyOffset: paragraph.pitchMode === "fixed" ? cursorState.keyOffset : rendered.state.keyOffset,
            timeSignature: cursorState.timeSignature,
          };
        }
        continue;
      }

      if (matchingParagraphs.length === 0) {
        timelinePosition += paragraphDuration;
        continue;
      }

      const leadingAndInterior: PlaybackDirectiveEvent[] = [];
      const trailing: PlaybackDirectiveEvent[] = [];
      const sectionEnd = timelinePosition + paragraphDuration;

      for (const paragraph of matchingParagraphs) {
        const entryBeat = this.entryInitialBeat(paragraph, sheet, cursorState.timeSignature);
        const start = timelinePosition + paragraph.start * this.measureDuration(entryBeat);
        const minTimeSigPos = paragraph.start < 0 && timelinePosition > 0 ? timelinePosition : start;
        const paragraphState = paragraph.pitchMode === "fixed" ? { ...cursorState, keyOffset: 0 } : cursorState;
        const rendered = this.renderParagraph(paragraph, start, paragraphState, paragraph.pitchMode === "fixed", minTimeSigPos);
        for (const dir of rendered.directives) {
          if (dir.kind.type === "breathMark") continue;
          const shifted: PlaybackDirectiveEvent = {
            position: dir.position + offset,
            kind: dir.kind,
            state: dir.state,
          };
          if (dir.position >= sectionEnd - 1e-6) {
            trailing.push(shifted);
          } else {
            leadingAndInterior.push(shifted);
          }
        }
        cursorState = {
          ...rendered.state,
          keyOffset: paragraph.pitchMode === "fixed" ? cursorState.keyOffset : rendered.state.keyOffset,
          timeSignature: cursorState.timeSignature,
        };
      }
      orderedDirectives.push(...leadingAndInterior, ...trailing);
      timelinePosition += paragraphDuration;
    }

    const merged: PlaybackDirectiveEvent[] = [];
    for (const directive of orderedDirectives) {
      const existingIdx = merged.findIndex(
        (existing) =>
          Math.abs(existing.position - directive.position) < 1e-6 &&
          JSON.stringify(existing.kind) === JSON.stringify(directive.kind)
      );
      if (existingIdx >= 0) {
        merged.splice(existingIdx, 1);
      }
      merged.push(directive);
    }

    let state: PlaybackState = {
      tempo: sheet.speed > 0 ? clampTempo(sheet.speed) : DEFAULT_TEMPO_BPM,
      keyOffset: sheet.keySignature.semitoneOffset,
      timeSignature: sheet.beat,
      dynamicLevel: "mf",
    };
    const directives = merged
      .map((directive, index) => ({ directive, index }))
      .sort((a, b) => (Math.abs(a.directive.position - b.directive.position) < 1e-6 ? a.index - b.index : a.directive.position - b.directive.position))
      .map(({ directive }) => directive)
      .map((directive) => {
        state = this.applyDirective(directive.kind, state);
        return { position: directive.position, kind: directive.kind, state };
      });

    return {
      events: [],
      directives,
      duration: Math.max(0, ...sourceTimelines.map((timeline) => timeline.duration)),
    };
  }

  private static nextTupletId = 1;

  private static resolveParagraphLyrics(
    sections: Section[],
    selectedStanza?: number
  ): Map<string, { lyric: PlaybackLyric; stanzaLyrics: PlaybackLyric[] }> | undefined {
    if (!sections.some((s) => s.lyricBlocks && s.lyricBlocks.length > 0)) return undefined;

    const selectLineForBlock = (lines: LyricLine[]): LyricLine | undefined => {
      if (lines.length === 0) return undefined;
      const sorted = [...lines].sort((a, b) => (a.stanza ?? 0) - (b.stanza ?? 0));
      if (selectedStanza !== undefined) {
        return (
          sorted.find((l) => l.stanza === selectedStanza) ??
          sorted.find((l) => l.stanza === undefined) ??
          sorted[0]
        );
      }
      return (
        sorted.find((l) => l.stanza === undefined) ??
        sorted.find((l) => l.stanza === 1) ??
        sorted[0]
      );
    };

    const resolveTokensForLineSeq = (
      items: Array<{ key: string; token: LyricSoundingToken; stanza?: number }>
    ): Map<string, PlaybackLyric> => {
      const out = new Map<string, PlaybackLyric>();
      let prevHyphenated = false;

      for (let k = 0; k < items.length; k++) {
        const { key, token, stanza } = items[k];
        if (token.kind === "tie") {
          out.set(key, {
            kind: "tie",
            text: "-",
            rawText: "-",
            cleanWord: "-",
            ...(stanza !== undefined ? { stanza } : {}),
          });
        } else if (token.kind === "rest") {
          prevHyphenated = false;
          out.set(key, {
            kind: "rest",
            text: "0",
            rawText: "0",
            cleanWord: "0",
            ...(stanza !== undefined ? { stanza } : {}),
          });
        } else {
          let tieCount = 0;
          while (
            k + 1 + tieCount < items.length &&
            items[k + 1 + tieCount].token.kind === "tie"
          ) {
            tieCount++;
          }
          const isCjkMelismaLeadIn = Boolean(
            token.isHyphenated && tieCount > 0 && /\p{Script=Han}/u.test(token.cleanWord)
          );
          const currHyphenated = Boolean(token.isHyphenated && !isCjkMelismaLeadIn);
          const effectiveRawText =
            isCjkMelismaLeadIn && token.rawText.endsWith("-")
              ? token.rawText.slice(0, -1)
              : token.rawText;

          let syllabic: LyricSyllabic;
          if (!prevHyphenated && currHyphenated) syllabic = "begin";
          else if (prevHyphenated && currHyphenated) syllabic = "middle";
          else if (prevHyphenated && !currHyphenated) syllabic = "end";
          else syllabic = "single";

          prevHyphenated = currHyphenated;

          out.set(key, {
            kind: "syllable",
            text: token.text,
            rawText: effectiveRawText,
            cleanWord: token.cleanWord,
            syllabic,
            ...(currHyphenated ? { isHyphenated: true } : {}),
            ...(tieCount > 0 ? { melismaStart: true, melismaSlots: tieCount } : {}),
            ...(stanza !== undefined ? { stanza } : {}),
          });
        }
      }
      return out;
    };

    const collectBlockMeasureSlots = (
      section: Section,
      sectionIdx: number,
      mSpanStartGroup: number,
      mSpanEndGroup: number
    ): string[] => {
      const slotKeys: string[] = [];
      for (let gIdx = mSpanStartGroup; gIdx < mSpanEndGroup; gIdx++) {
        const g = section.unitGroups[gIdx];
        if (!g) continue;
        for (let uIdx = 0; uIdx < g.units.length; uIdx++) {
          slotKeys.push(`${sectionIdx}:${gIdx}:${uIdx}`);
        }
      }
      return slotKeys;
    };

    const activeSeq: Array<{ key: string; token: LyricSoundingToken; stanza?: number }> = [];
    const stanzaSeqs = new Map<
      number | string,
      Array<{ key: string; token: LyricSoundingToken; stanza?: number }>
    >();

    for (let sectionIdx = 0; sectionIdx < sections.length; sectionIdx++) {
      const section = sections[sectionIdx];
      if (!section.lyricBlocks || section.lyricBlocks.length === 0) continue;

      for (const block of section.lyricBlocks) {
        const activeLine = selectLineForBlock(block.lyricLines);
        const sortedLines = [...block.lyricLines].sort(
          (a, b) => (a.stanza ?? 0) - (b.stanza ?? 0)
        );
        const candidateLines =
          selectedStanza !== undefined
            ? activeLine
              ? [activeLine]
              : []
            : sortedLines;

        for (let mIdx = 0; mIdx < block.melodicMeasures.length; mIdx++) {
          const mSpan = block.melodicMeasures[mIdx];
          const slotKeys = collectBlockMeasureSlots(
            section,
            sectionIdx,
            mSpan.startGroupIndex,
            mSpan.endGroupIndex
          );

          if (activeLine && activeLine.measures[mIdx]) {
            const tokens = activeLine.measures[mIdx].soundingTokens;
            const count = Math.min(slotKeys.length, tokens.length);
            for (let s = 0; s < count; s++) {
              activeSeq.push({
                key: slotKeys[s],
                token: tokens[s],
                stanza: activeLine.stanza,
              });
            }
          }

          for (const lLine of candidateLines) {
            const stanzaId = lLine.stanza ?? "default";
            if (!stanzaSeqs.has(stanzaId)) {
              stanzaSeqs.set(stanzaId, []);
            }
            const seq = stanzaSeqs.get(stanzaId)!;
            if (lLine.measures[mIdx]) {
              const tokens = lLine.measures[mIdx].soundingTokens;
              const count = Math.min(slotKeys.length, tokens.length);
              for (let s = 0; s < count; s++) {
                seq.push({
                  key: slotKeys[s],
                  token: tokens[s],
                  stanza: lLine.stanza ?? 1,
                });
              }
            }
          }
        }
      }
    }

    const activeResolved = resolveTokensForLineSeq(activeSeq);
    const stanzaResolvedList = Array.from(stanzaSeqs.values()).map((seq) =>
      resolveTokensForLineSeq(seq)
    );

    const finalMap = new Map<
      string,
      { lyric: PlaybackLyric; stanzaLyrics: PlaybackLyric[] }
    >();
    for (const [key, lyric] of activeResolved.entries()) {
      const stanzaLyrics: PlaybackLyric[] = [];
      for (const sMap of stanzaResolvedList) {
        const sLyric = sMap.get(key);
        if (sLyric) stanzaLyrics.push(sLyric);
      }
      finalMap.set(key, {
        lyric,
        stanzaLyrics: stanzaLyrics.length > 0 ? stanzaLyrics : [lyric],
      });
    }
    return finalMap;
  }

  private static renderParagraph(
    paragraph: Entry,
    start: number,
    initialState: PlaybackState,
    fixedPitch = false,
    minTimeSignaturePosition?: number,
    selectedStanza?: number
  ): { events: PlaybackEvent[]; directives: PlaybackDirectiveEvent[]; state: PlaybackState; duration: number } {
    let state = { ...initialState };
    const events: PlaybackEvent[] = [];
    const directives: PlaybackDirectiveEvent[] = [];
    let position = start;
    const effectiveMinTimeSigPos = minTimeSignaturePosition ?? start;
    const deferredTimeSignatures: { position: number; kind: SectionDirectiveKind }[] = [];
    const paragraphLyrics = TmdPlaybackRenderer.resolveParagraphLyrics(paragraph.sections, selectedStanza);

    for (let sectionIdx = 0; sectionIdx < paragraph.sections.length; sectionIdx++) {
      const section = paragraph.sections[sectionIdx];
      const unitDuration = 4.0 / Math.max(1, section.noteLength);
      const sortedDirectives = [...section.directives].sort((a, b) => a.position - b.position);
      let directiveIndex = 0;
      let sectionPosition = 0;

      for (let groupIdx = 0; groupIdx < section.unitGroups.length; groupIdx++) {
        const group = section.unitGroups[groupIdx];
        while (deferredTimeSignatures.length > 0 && position >= effectiveMinTimeSigPos - 1e-6) {
          const deferred = deferredTimeSignatures.shift()!;
          state = TmdPlaybackRenderer.applyDirective(deferred.kind, state, fixedPitch);
          directives.push({ position: deferred.position, kind: deferred.kind, state });
        }
        while (directiveIndex < sortedDirectives.length && sortedDirectives[directiveIndex].position <= sectionPosition) {
          const dir = sortedDirectives[directiveIndex];
          if (dir.kind.type === "timeSignature" && position < effectiveMinTimeSigPos - 1e-6) {
            deferredTimeSignatures.push({ position: effectiveMinTimeSigPos, kind: dir.kind });
          } else {
            state = TmdPlaybackRenderer.applyDirective(dir.kind, state, fixedPitch);
            directives.push({ position, kind: dir.kind, state });
          }
          directiveIndex++;
        }

        const groupDuration = Math.max(0, group.length) * unitDuration;
        const activeUnits = group.units.filter((u) => u.type !== "tie");

        if (activeUnits.length === 0) {
          if (events.length > 0) {
            const lastPosition = events[events.length - 1].position;
            for (let i = events.length - 1; i >= 0 && Math.abs(events[i].position - lastPosition) < 1e-6; i--) {
              events[i] = { ...events[i], duration: events[i].duration + groupDuration, tuplet: undefined };
            }
          } else {
            const slotLyric = paragraphLyrics?.get(`${sectionIdx}:${groupIdx}:0`);
            events.push({
              position,
              duration: groupDuration,
              content: { type: "rest" },
              state,
              ...(slotLyric ? { lyric: slotLyric.lyric, stanzaLyrics: slotLyric.stanzaLyrics } : {}),
            });
          }
        } else {
          // If the group contains internal ties (e.g. (1 2 3 -)%(--)), calculate slots based on total units
          // Each slot in the tuplet has baseSlotDuration = groupDuration / group.units.length
          const slotCount = Math.max(1, group.units.length);
          const spanCount = Math.max(1, group.length);
          const baseSlotDuration = groupDuration / slotCount;
          const isSlotPowerOf2 = (slotCount & (slotCount - 1)) === 0;
          const isSpanPowerOf2 = (spanCount & (spanCount - 1)) === 0;
          let tupletSpec: { id: number; actual: number; normal: number; writtenSlotDuration: number } | undefined;
          if (slotCount >= 2 && (!isSlotPowerOf2 || !isSpanPowerOf2)) {
            const tupletId = TmdPlaybackRenderer.nextTupletId++;
            const normal = isSlotPowerOf2
              ? spanCount
              : 1 << Math.floor(Math.log2(slotCount));
            const writtenSlotDuration = isSlotPowerOf2
              ? unitDuration
              : groupDuration / normal;
            tupletSpec = {
              id: tupletId,
              actual: slotCount,
              normal,
              writtenSlotDuration,
            };
          }
          let currentEventIndices: number[] = [];

          group.units.forEach((unit, idx) => {
            const slotLyric = paragraphLyrics?.get(`${sectionIdx}:${groupIdx}:${idx}`);
            if (unit.type === "tie") {
              if (currentEventIndices.length > 0) {
                for (const index of currentEventIndices) {
                  events[index].duration += baseSlotDuration;
                  if (events[index].tuplet && tupletSpec) {
                    events[index].tuplet = {
                      ...events[index].tuplet!,
                      writtenDuration: events[index].tuplet!.writtenDuration + tupletSpec.writtenSlotDuration,
                    };
                  }
                }
              } else if (events.length > 0) {
                // Leading tie inside group extends all simultaneous events from preceding group
                const lastPos = events[events.length - 1].position;
                for (let k = events.length - 1; k >= 0; k--) {
                  if (Math.abs(events[k].position - lastPos) < 1e-6) {
                    events[k].duration += baseSlotDuration;
                    events[k].tuplet = undefined;
                  } else {
                    break;
                  }
                }
              } else {
                const tuplet = tupletSpec
                  ? { id: tupletSpec.id, actual: tupletSpec.actual, normal: tupletSpec.normal, writtenDuration: tupletSpec.writtenSlotDuration }
                  : undefined;
                events.push({
                  position: position + idx * baseSlotDuration,
                  duration: baseSlotDuration,
                  content: { type: "rest" },
                  state,
                  tuplet,
                  ...(slotLyric ? { lyric: slotLyric.lyric, stanzaLyrics: slotLyric.stanzaLyrics } : {}),
                });
                currentEventIndices = [events.length - 1];
              }
            } else {
              const content = TmdPlaybackRenderer.contentOf(unit);
              const tuplet = tupletSpec
                ? { id: tupletSpec.id, actual: tupletSpec.actual, normal: tupletSpec.normal, writtenDuration: tupletSpec.writtenSlotDuration }
                : undefined;
              if (unit.type === "multiNote") {
                currentEventIndices = [];
                for (const note of unit.notes) {
                  events.push({
                    position: position + idx * baseSlotDuration,
                    duration: baseSlotDuration,
                    content: { type: "note", note },
                    state,
                    tuplet: tuplet ? { ...tuplet } : undefined,
                    ...(slotLyric ? { lyric: slotLyric.lyric, stanzaLyrics: slotLyric.stanzaLyrics } : {}),
                  });
                  currentEventIndices.push(events.length - 1);
                }
              } else if (content) {
                events.push({
                  position: position + idx * baseSlotDuration,
                  duration: baseSlotDuration,
                  content,
                  state,
                  tuplet,
                  ...(slotLyric ? { lyric: slotLyric.lyric, stanzaLyrics: slotLyric.stanzaLyrics } : {}),
                });
                currentEventIndices = [events.length - 1];
              }
            }
          });
        }

        const nextSectionPosition = sectionPosition + group.length;
        while (
          directiveIndex < sortedDirectives.length &&
          sortedDirectives[directiveIndex].position < nextSectionPosition - 1e-6
        ) {
          const dir = sortedDirectives[directiveIndex];
          const dirBeatPos = position + (dir.position - sectionPosition) * unitDuration;
          state = TmdPlaybackRenderer.applyDirective(dir.kind, state, fixedPitch);
          directives.push({ position: dirBeatPos, kind: dir.kind, state });
          directiveIndex++;
        }

        position += groupDuration;
        sectionPosition = nextSectionPosition;
      }

      while (deferredTimeSignatures.length > 0) {
        const deferred = deferredTimeSignatures.shift()!;
        state = TmdPlaybackRenderer.applyDirective(deferred.kind, state, fixedPitch);
        directives.push({ position: deferred.position, kind: deferred.kind, state });
      }

      while (directiveIndex < sortedDirectives.length) {
        const dir = sortedDirectives[directiveIndex];
        state = TmdPlaybackRenderer.applyDirective(dir.kind, state, fixedPitch);
        directives.push({ position, kind: dir.kind, state });
        directiveIndex++;
      }
    }

    return { events, directives, state, duration: position - start };
  }

  private static contentOf(unit: Unit): PlaybackContent | null {
    switch (unit.type) {
      case "note": return { type: "note", note: unit.note };
      case "multiNote": return null;
      case "chord": return { type: "chord", chord: unit.chord };
      case "rest": return { type: "rest" };
      case "percussion": return { type: "percussion", pattern: unit.pattern };
      case "tie": return null;
    }
  }

  private static applyDirective(kind: SectionDirectiveKind, state: PlaybackState, fixedPitch = false): PlaybackState {
    if (fixedPitch && (kind.type === "absoluteKey" || kind.type === "relativeKey" || kind.type === "explicitKey" || kind.type === "fixedPitch")) {
      return state;
    }
    switch (kind.type) {
      case "tempo":
        return { ...state, tempo: clampTempo(kind.bpm) };
      case "relativeTempo":
        return { ...state, tempo: clampTempo(state.tempo + kind.deltaBpm) };
      case "absoluteKey":
        return { ...state, keyOffset: KeySignature.parse(kind.key).semitoneOffset };
      case "relativeKey":
        return { ...state, keyOffset: state.keyOffset + kind.semitones };
      case "explicitKey":
        // `key=` is notation metadata only; it must not alter sounding pitch.
        return state;
      case "dynamics":
        return { ...state, dynamicLevel: kind.mark };
      case "fixedPitch":
        return { ...state, keyOffset: 0 };
      case "timeSignature":
        return { ...state, timeSignature: kind.beat };
      case "breathMark":
        return state;
    }
  }

  public static durationOf(name: string, sheet: Sheet, beat: Beat = sheet.beat): number {
    const matching = sheet.entries.filter((p) => p.name === name);
    if (matching.length === 0) return 0;

    return Math.max(
      ...matching.map((p) => {
        const paragraphBeat = TmdPlaybackRenderer.entryInitialBeat(p, sheet, beat);
        const lead = p.start * TmdPlaybackRenderer.measureDuration(paragraphBeat);
        const sectionsDuration = p.sections.reduce((tot, sec) => {
          const unitDuration = 4.0 / Math.max(1, sec.noteLength);
          return tot + sec.unitGroups.reduce((acc, g) => acc + Math.max(0, g.length) * unitDuration, 0);
        }, 0);
        return lead + sectionsDuration;
      })
    );
  }

  public static globalEarliestPosition(inputSheet: Sheet): number {
    const sheet = TmdMacroEvaluator.expandThrowing(inputSheet);
    let state = this.initialStateFor(sheet);
    let timelinePosition = 0;
    let earliest = 0;
    const orders = this.ordersFor(sheet);
    for (const order of orders) {
      const visited = this.visitOrder(order, state);
      state = visited.state;
      if (visited.name === undefined) continue;
      const matching = sheet.entries.filter((p) => p.name === visited.name);
      for (const paragraph of matching) {
        const entryBeat = TmdPlaybackRenderer.entryInitialBeat(paragraph, sheet, state.timeSignature);
        earliest = Math.min(earliest, timelinePosition + paragraph.start * TmdPlaybackRenderer.measureDuration(entryBeat));
        state = TmdPlaybackRenderer.renderParagraph(paragraph, timelinePosition, state).state;
      }
      timelinePosition += TmdPlaybackRenderer.durationOf(visited.name, sheet, state.timeSignature);
    }
    return earliest;
  }

  public static measureDuration(beat: Beat): number {
    return (Math.max(1, beat.count) * 4.0) / Math.max(1, beat.noteValue);
  }

  /**
   * Builds piece-wise constant tempo/meter segments with integrated start times in seconds.
   */
  public static buildTempoSegments(
    initialTempo: number,
    initialBeat: Beat,
    directives: PlaybackDirectiveEvent[]
  ): TempoSegment[] {
    const startBpm = initialTempo > 0 ? clampTempo(initialTempo) : DEFAULT_TEMPO_BPM;
    const segments: TempoSegment[] = [
      {
        quarterStart: 0,
        secondStart: 0,
        bpm: startBpm,
        timeSignature: initialBeat,
      },
    ];

    const sortedDirectives = [...directives].sort((a, b) => a.position - b.position);
    for (const directive of sortedDirectives) {
      if (
        directive.kind.type === "tempo" ||
        directive.kind.type === "relativeTempo" ||
        directive.kind.type === "timeSignature"
      ) {
        const last = segments[segments.length - 1];
        const bpm = clampTempo(directive.state.tempo);
        if (directive.position > last.quarterStart) {
          const deltaQuarters = directive.position - last.quarterStart;
          const deltaSeconds = deltaQuarters * (60.0 / last.bpm);
          segments.push({
            quarterStart: directive.position,
            secondStart: last.secondStart + deltaSeconds,
            bpm,
            timeSignature: directive.state.timeSignature,
          });
        } else if (directive.position <= last.quarterStart) {
          last.bpm = bpm;
          last.timeSignature = directive.state.timeSignature;
        }
      }
    }
    return segments;
  }

  /**
   * Converts a quarter-note position into elapsed seconds using precomputed tempo segments.
   */
  public static quarterToSeconds(quarter: number, segments: TempoSegment[]): number {
    const first = segments[0] ?? { quarterStart: 0, secondStart: 0, bpm: DEFAULT_TEMPO_BPM, timeSignature: { count: 4, noteValue: 4 } };
    if (quarter <= 0) {
      return quarter * (60.0 / first.bpm);
    }
    let seg = first;
    for (let i = segments.length - 1; i >= 0; i--) {
      if (quarter >= segments[i].quarterStart) {
        seg = segments[i];
        break;
      }
    }
    const deltaQuarters = quarter - seg.quarterStart;
    return seg.secondStart + deltaQuarters * (60.0 / seg.bpm);
  }
}

export interface TempoSegment {
  quarterStart: number;
  secondStart: number;
  bpm: number;
  timeSignature: Beat;
}
