import { SheetInstrumentHelper } from "../domain/index.js";
import { Measure, PlaybackDirectiveEvent, PlaybackLyric, TmdMeasureRenderer } from "../playback/index.js";
import { Beat, ChordSymbol, metronomeTempoForBeat, Note, PercussionStroke, PitchMapping, Sheet } from "../syntax/index.js";
import type { NotationExportOptions } from "./options.js";

function beatsEqual(a: Beat, b: Beat): boolean {
  return a.count === b.count && a.noteValue === b.noteValue;
}

export class TmdMusicXMLGenerator {
  public static generateMusicXML(rawSheet: Sheet, options: NotationExportOptions = {}): string {
    const { sheet, instruments } = SheetInstrumentHelper.preparedForExport(rawSheet);
    const metaCreators = Object.keys(sheet.metadata)
      .sort()
      .map((key) => {
        const value = sheet.metadata[key];
        const type = key.toLowerCase() === "lyrics" ? "lyricist" : key.toLowerCase() === "arranger" ? "arranger" : "composer";
        return `    <creator type="${type}">${TmdMusicXMLGenerator.escapeXML(value)}</creator>`;
      })
      .join("\n");

    let xml = `<?xml version="1.0" encoding="UTF-8"?>\n`;
    xml += `<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">\n`;
    xml += `<score-partwise version="4.0">\n`;
    xml += `  <work>\n`;
    xml += `    <work-title>${TmdMusicXMLGenerator.escapeXML(sheet.name || "Untitled Score")}</work-title>\n`;
    xml += `  </work>\n`;
    xml += `  <identification>\n`;
    xml += `    <creator type="composer">TMD</creator>\n`;
    if (metaCreators.length > 0) xml += `${metaCreators}\n`;
    xml += `    <encoding>\n      <software>Tmd-TS MusicXML Exporter</software>\n    </encoding>\n`;
    xml += `  </identification>\n\n`;

    xml += `  <part-list>\n`;
    instruments.forEach((inst, idx) => {
      const partID = `P${idx + 1}`;
      xml += `    <score-part id="${partID}">\n`;
      xml += `      <part-name>${TmdMusicXMLGenerator.escapeXML(inst)}</part-name>\n`;
      xml += `    </score-part>\n`;
    });
    xml += `  </part-list>\n\n`;

    const partMeasures = instruments.map((inst) => ({
      instrument: inst,
      measures: (() => {
        const rendered = TmdMeasureRenderer.renderMeasures(sheet, inst, options.flattenRepeats === true);
        return options.flattenRepeats ? rendered : rendered.filter((m) => !m.foldedIntoRepeat);
      })(),
    }));
    const divisions = TmdMusicXMLGenerator.resolveDivisions(partMeasures.map((p) => p.measures));

    partMeasures.forEach((entry, idx) => {
      const partID = `P${idx + 1}`;
      xml += `  <part id="${partID}">\n`;
      xml += TmdMusicXMLGenerator.generatePartMeasures(entry.instrument, entry.measures, sheet, divisions);
      xml += `  </part>\n`;
    });

    xml += `</score-partwise>\n`;
    return xml;
  }

  private static resolveDivisions(allPartMeasures: Measure[][]): number {
    let divisions = 48;
    let needsFactor5 = false;
    let needsFactor7 = false;
    for (const measures of allPartMeasures) {
      for (const measure of measures) {
        for (const event of measure.events) {
          const q = event.duration;
          const in48 = q * 48.0;
          if (Math.abs(Math.round(in48) - in48) > 1e-3) {
            const in240 = q * 240.0;
            if (Math.abs(Math.round(in240) - in240) < 1e-3) {
              needsFactor5 = true;
            }
            const in336 = q * 336.0;
            if (Math.abs(Math.round(in336) - in336) < 1e-3) {
              needsFactor7 = true;
            }
          }
        }
      }
    }
    if (needsFactor5) divisions *= 5;
    if (needsFactor7) divisions *= 7;
    return divisions;
  }

  private static resolveMeasureDivisions(measure: Measure, baseDivisions: number): number {
    const allExactInBase = measure.events.every((ev) => {
      const scaled = ev.duration * baseDivisions;
      return Math.abs(Math.round(scaled) - scaled) < 1e-3;
    });
    if (allExactInBase) {
      return baseDivisions;
    }

    let binaryBase = 48;
    for (const sub of [32, 64, 128, 256]) {
      const candidate = sub * 3;
      const needsSub = measure.events.some((ev) => {
        const prevScaled = ev.duration * binaryBase;
        const nextScaled = ev.duration * candidate;
        return Math.abs(Math.round(prevScaled) - prevScaled) >= 1e-3 &&
               Math.abs(Math.round(nextScaled) - nextScaled) < 1e-3;
      });
      if (needsSub) {
        binaryBase = candidate;
      }
    }

    let divs = binaryBase;
    for (const prime of [5, 7, 11, 13, 17, 19, 23]) {
      const needsPrime = measure.events.some((ev) => {
        const curScaled = ev.duration * divs;
        if (Math.abs(Math.round(curScaled) - curScaled) < 1e-3) return false;
        const primeScaled = ev.duration * binaryBase * prime;
        return Math.abs(Math.round(primeScaled) - primeScaled) < 1e-3;
      });
      if (needsPrime) {
        divs *= prime;
      }
    }
    return divs;
  }

  private static generatePartMeasures(instrument: string, measures: Measure[], sheet: Sheet, divisions: number): string {
    let xml = "";

    const initialKey =
      sheet.declaredKey ||
      PitchMapping.tonicScaleInfo(sheet.keySignature.semitoneOffset).name;
    let defaultKeyStepAlters = PitchMapping.keySignatureStepAlters(initialKey);
    let currentBeat: Beat = measures[0]?.timeSignature ?? sheet.beat;
    let currentDivisions = divisions;
    let currentLocalBeat: Beat | null = null;

    for (let mIdx = 0; mIdx < measures.length; mIdx++) {
      const measure = measures[mIdx];
      let content = "";
      const measureStepAlters = new Map<number, number[]>();
      const measureDivisions = TmdMusicXMLGenerator.resolveMeasureDivisions(measure, divisions);
      if (measure.index === 0) {
        currentBeat = measure.timeSignature;
        currentDivisions = measureDivisions;
        content += TmdMusicXMLGenerator.generateAttributesXML(sheet, instrument, currentDivisions, measure.timeSignature);
      } else {
        if (measureDivisions !== currentDivisions) {
          currentDivisions = measureDivisions;
          content += `      <attributes><divisions>${currentDivisions}</divisions></attributes>\n`;
        }
        if (!beatsEqual(measure.timeSignature, currentBeat)) {
          currentBeat = measure.timeSignature;
          content += `      <attributes><time><beats>${currentBeat.count}</beats><beat-type>${currentBeat.noteValue}</beat-type></time></attributes>\n`;
        }
      }
      for (const directive of measure.directives) {
        switch (directive.kind.type) {
          case "timeSignature":
            continue;
          case "explicitKey":
            defaultKeyStepAlters = PitchMapping.keySignatureStepAlters(directive.kind.key);
            measureStepAlters.clear();
            break;
          case "absoluteKey":
          case "relativeKey": {
            const newKey = PitchMapping.tonicScaleInfo(directive.state.keyOffset).name;
            defaultKeyStepAlters = PitchMapping.keySignatureStepAlters(newKey);
            measureStepAlters.clear();
            break;
          }
          case "fixedPitch":
            defaultKeyStepAlters = PitchMapping.keySignatureStepAlters("C");
            measureStepAlters.clear();
            break;
        }
        content += TmdMusicXMLGenerator.generatePlaybackDirectiveXML(directive);
      }

      const expectedMeasureDuration = Math.max(1, Math.round(measure.nominalDuration * currentDivisions));
      const groups = TmdMeasureRenderer.groupSimultaneousEvents(measure.events);
      const groupDurations: number[] = groups.map((group, idx) => {
        const nonChordEvents = group.filter((e) => e.content.type !== "chord");
        const pool = nonChordEvents.length > 0 ? nonChordEvents : group;
        const poolDur = Math.max(...pool.map((e) => e.duration));
        const startOffset = group[0]?.startOffset ?? 0;
        const nextOffset =
          idx + 1 < groups.length
            ? (groups[idx + 1][0]?.startOffset ?? measure.nominalDuration)
            : measure.nominalDuration;
        const maxSpan = Math.max(0, nextOffset - startOffset);
        const groupDur = maxSpan > 1e-6 ? Math.min(poolDur, maxSpan) : poolDur;
        return Math.max(1, Math.round(groupDur * currentDivisions));
      });
      const totalDur = groupDurations.reduce((acc, d) => acc + d, 0);
      let diff = expectedMeasureDuration - totalDur;
      if (diff > 0 && groupDurations.length > 0) {
        groupDurations[groupDurations.length - 1] += diff;
      } else if (diff < 0 && groupDurations.length > 0) {
        for (let i = groupDurations.length - 1; i >= 0 && diff < 0; i--) {
          const reducible = groupDurations[i] - 1;
          if (reducible > 0) {
            const take = Math.min(reducible, -diff);
            groupDurations[i] -= take;
            diff += take;
          }
        }
      }

      if (!measure.events.some((ev) => ev.content.type !== "rest")) {
        currentLocalBeat = null;
      }

      groups.forEach((group, groupIdx) => {
        const soundingEvent = group.find((ev) => ev.content.type !== "rest");
        if (soundingEvent) {
          const localBeat = soundingEvent.state.timeSignature;
          if (!beatsEqual(localBeat, measure.timeSignature)) {
            if (!currentLocalBeat || !beatsEqual(currentLocalBeat, localBeat)) {
              content += `      <direction placement="above">\n        <direction-type>\n          <words>[${localBeat.count}/${localBeat.noteValue}]</words>\n        </direction-type>\n      </direction>\n`;
              currentLocalBeat = localBeat;
            }
          } else {
            currentLocalBeat = null;
          }
        }

        const duration = groupDurations[groupIdx];
        const hasNonChordInGroup = group.some((e) => e.content.type !== "chord");
        const chunks = TmdMusicXMLGenerator.decomposeDivisions(duration, currentDivisions);
        chunks.forEach((chunkDur, chunkIdx) => {
          const isFirstChunk = chunkIdx === 0;
          const isLastChunk = chunkIdx === chunks.length - 1;
          let emittedNoteInGroup = false;
          group.forEach((event) => {
            const isChord = emittedNoteInGroup;
            switch (event.content.type) {
              case "note": {
                let accidentalText: string | undefined;
                if (isFirstChunk) {
                  const spelled = PitchMapping.spellNote(event.content.note, event.state.keyOffset);
                  const clampedOctave = Math.min(9, Math.max(0, spelled.octave));
                  const octaveAlters = measureStepAlters.get(clampedOctave)
                    ? [...measureStepAlters.get(clampedOctave)!]
                    : [...defaultKeyStepAlters];
                  const expectedAlter = octaveAlters[spelled.stepIndex];
                  if (spelled.alter !== expectedAlter && !event.tieStop) {
                    octaveAlters[spelled.stepIndex] = spelled.alter;
                    measureStepAlters.set(clampedOctave, octaveAlters);
                    accidentalText = TmdMusicXMLGenerator.musicXMLAccidentalName(spelled.alter);
                  }
                }
                const subTieStop = isFirstChunk ? event.tieStop : true;
                const subTieStart = isLastChunk ? event.tieStart : true;
                const noteLyrics =
                  isFirstChunk && !isChord && (!event.tieStop || event.lyric?.kind === "tie")
                    ? event.stanzaLyrics && event.stanzaLyrics.length > 0
                      ? event.stanzaLyrics
                      : event.lyric
                        ? [event.lyric]
                        : undefined
                    : undefined;
                const noteBreathMark = Boolean(isLastChunk && !isChord && event.breathMark);
                content += TmdMusicXMLGenerator.generateNoteXML(
                  event.content.note,
                  chunkDur,
                  currentDivisions,
                  event.state.keyOffset,
                  subTieStart,
                  subTieStop,
                  isChord,
                  accidentalText,
                  noteLyrics,
                  noteBreathMark
                );
                emittedNoteInGroup = true;
                break;
              }
              case "chord":
                if (isFirstChunk) {
                  content += TmdMusicXMLGenerator.generateChordXML(
                    event.content.chord,
                    chunkDur,
                    currentDivisions,
                    event.state.keyOffset,
                    !hasNonChordInGroup
                  );
                } else if (!hasNonChordInGroup) {
                  content += TmdMusicXMLGenerator.generateRestXML(chunkDur, currentDivisions);
                }
                break;
              case "rest":
                content += TmdMusicXMLGenerator.generateRestXML(chunkDur, currentDivisions);
                break;
              case "percussion":
                if (isFirstChunk) {
                  content += TmdMusicXMLGenerator.generatePercussionXML(event.content.pattern, duration, currentDivisions);
                }
                break;
            }
          });
        });
      });

      if (measure.repeatStart) {
        content += '        <barline location="left"><bar-style>heavy-light</bar-style><repeat direction="forward"/></barline>\n';
      }
      if (measure.voltaStartNumber !== undefined) {
        content += `        <barline location="left"><ending number="${measure.voltaStartNumber}" type="start"/></barline>\n`;
      }
      if (measure.voltaEndNumber === 1) {
        content += '        <barline location="right"><bar-style>light-heavy</bar-style><ending number="1" type="stop"/><repeat direction="backward"/></barline>\n';
      } else if (measure.voltaEndNumber === 2) {
        const style = mIdx === measures.length - 1 ? 'light-heavy' : 'light-light';
        content += `        <barline location="right"><bar-style>${style}</bar-style><ending number="2" type="discontinue"/></barline>\n`;
      } else if ((measure.repeatEndCount ?? 0) > 1) {
        content += `        <barline location="right"><bar-style>light-heavy</bar-style><repeat direction="backward" times="${measure.repeatEndCount}"/></barline>\n`;
      } else if (mIdx === measures.length - 1) {
        content += '        <barline location="right"><bar-style>light-heavy</bar-style></barline>\n';
      } else if (measures[mIdx + 1].sectionName !== measure.sectionName) {
        content += '        <barline location="right"><bar-style>light-light</bar-style></barline>\n';
      }
      const implicit = measure.isPickup ? ' implicit="yes"' : '';
      xml += `    <measure number="${mIdx + 1}"${implicit}>\n${content}    </measure>\n\n`;
    }

    return xml;
  }

  private static decomposeDivisions(totalDivisions: number, divisions: number): number[] {
    const total = Math.max(1, totalDivisions);
    if (TmdMusicXMLGenerator.durationInfo(total, divisions) !== null) {
      return [total];
    }
    const d = divisions;
    const standardAtoms = [
      4 * d,
      3 * d,
      2 * d,
      d + d / 2,
      d,
      d / 2 + d / 4,
      d / 2,
      d / 4 + d / 8,
      d / 4,
      d / 8 + d / 16,
      d / 8,
      d / 16,
      d / 32,
      d / 64,
      d / 128,
      d / 256,
    ].filter((val) => val > 0 && Number.isInteger(val));

    let remaining = total;
    const result: number[] = [];
    while (remaining > 0) {
      if (TmdMusicXMLGenerator.durationInfo(remaining, divisions) !== null) {
        result.push(remaining);
        break;
      }
      const match = standardAtoms.find((atom) => atom <= remaining);
      if (match !== undefined) {
        result.push(match);
        remaining -= match;
      } else {
        result.push(remaining);
        break;
      }
    }
    return result.length === 0 ? [total] : result;
  }

  private static durationInfo(duration: number, divisions: number): { type: string; dots: number; timeModification?: { actualNotes: number; normalNotes: number } } | null {
    const d = divisions;
    // Standard durations
    if (duration === 4 * d) return { type: "whole", dots: 0 };
    if (duration === 3 * d) return { type: "half", dots: 1 };
    if (duration === 2 * d) return { type: "half", dots: 0 };
    if (d % 2 === 0 && duration === d + d / 2) return { type: "quarter", dots: 1 };
    if (duration === d) return { type: "quarter", dots: 0 };
    if (d % 4 === 0 && duration === d / 2 + d / 4) return { type: "eighth", dots: 1 };
    if (d % 2 === 0 && duration === d / 2) return { type: "eighth", dots: 0 };
    if (d % 8 === 0 && duration === d / 4 + d / 8) return { type: "16th", dots: 1 };
    if (d % 4 === 0 && duration === d / 4) return { type: "16th", dots: 0 };
    if (d % 16 === 0 && duration === d / 8 + d / 16) return { type: "32nd", dots: 1 };
    if (d % 8 === 0 && duration === d / 8) return { type: "32nd", dots: 0 };
    if (d % 16 === 0 && duration === d / 16) return { type: "64th", dots: 0 };
    if (d % 32 === 0 && duration === d / 32) return { type: "128th", dots: 0 };
    if (d % 64 === 0 && duration === d / 64) return { type: "256th", dots: 0 };
    if (d % 128 === 0 && duration === d / 128) return { type: "512th", dots: 0 };
    if (d % 256 === 0 && duration === d / 256) return { type: "1024th", dots: 0 };

    const normalTypes: { dur: number; type: string }[] = [
      { dur: 4 * d, type: "whole" },
      { dur: 2 * d, type: "half" },
      { dur: d, type: "quarter" },
    ];
    if (d % 2 === 0) normalTypes.push({ dur: d / 2, type: "eighth" });
    if (d % 4 === 0) normalTypes.push({ dur: d / 4, type: "16th" });
    if (d % 8 === 0) normalTypes.push({ dur: d / 8, type: "32nd" });
    if (d % 16 === 0) normalTypes.push({ dur: d / 16, type: "64th" });

    const tupletRatios: [number, number][] = [
      [3, 2],
      [5, 4], [5, 3],
      [7, 4], [7, 5], [7, 6],
      [9, 8],
      [11, 8], [11, 7],
      [13, 8],
    ];

    for (const [actual, normal] of tupletRatios) {
      if (d % actual === 0) {
        for (const item of normalTypes) {
          if ((item.dur * normal) % actual === 0 && duration === (item.dur * normal) / actual) {
            return { type: item.type, dots: 0, timeModification: { actualNotes: actual, normalNotes: normal } };
          }
        }
      }
    }

    return null;
  }

  private static musicXMLAccidentalName(alter: number): string | undefined {
    switch (alter) {
      case 0: return "natural";
      case 1: return "sharp";
      case -1: return "flat";
      case 2: return "double-sharp";
      case -2: return "flat-flat";
      default: return alter > 2 ? "double-sharp" : (alter < -2 ? "flat-flat" : undefined);
    }
  }

  private static generateDurationElementsXML(duration: number, divisions: number, accidentalText?: string): string {
    const info = TmdMusicXMLGenerator.durationInfo(duration, divisions) ?? { type: "64th", dots: 0 };
    let xml = `        <type>${info.type}</type>\n`;
    for (let i = 0; i < info.dots; i++) {
      xml += `        <dot/>\n`;
    }
    if (accidentalText) {
      xml += `        <accidental>${accidentalText}</accidental>\n`;
    }
    if (info.timeModification) {
      xml += `        <time-modification>\n          <actual-notes>${info.timeModification.actualNotes}</actual-notes>\n          <normal-notes>${info.timeModification.normalNotes}</normal-notes>\n        </time-modification>\n`;
    }
    return xml;
  }

  private static generateRestXML(duration: number, divisions: number): string {
    let xml = `      <note>\n        <rest/>\n        <duration>${Math.max(1, duration)}</duration>\n`;
    xml += TmdMusicXMLGenerator.generateDurationElementsXML(duration, divisions);
    xml += `      </note>\n`;
    return xml;
  }

  private static generateClefXML(instrument: string, sheet: Sheet): string {
    if (SheetInstrumentHelper.isPercussionTrack(sheet, instrument)) {
      return `        <clef>\n          <sign>percussion</sign>\n        </clef>\n`;
    } else if (SheetInstrumentHelper.isBassClefInstrument(instrument)) {
      return `        <clef>\n          <sign>F</sign>\n          <line>4</line>\n        </clef>\n`;
    } else {
      return `        <clef>\n          <sign>G</sign>\n          <line>2</line>\n        </clef>\n`;
    }
  }

  public static semitoneOffsetToFifths(semitoneOffset: number): number {
    const normalized = ((semitoneOffset % 12) + 12) % 12;
    switch (normalized) {
      case 0: return 0;    // C
      case 1: return -5;   // Db
      case 2: return 2;    // D
      case 3: return -3;   // Eb
      case 4: return 4;    // E
      case 5: return -1;   // F
      case 6: return 6;    // F#
      case 7: return 1;    // G
      case 8: return -4;   // Ab
      case 9: return 3;    // A
      case 10: return -2;  // Bb
      case 11: return 5;   // B
      default: return 0;
    }
  }

  public static resolveMetronome(beat: { count: number; noteValue: number }, quarterBPM: number): { beatUnit: string; isDotted: boolean; perMinute: number } {
    const m = metronomeTempoForBeat(beat, quarterBPM);
    return { beatUnit: m.beatUnit, isDotted: m.isDotted, perMinute: m.perMinute };
  }

  private static generatePlaybackDirectiveXML(directive: PlaybackDirectiveEvent): string {
    switch (directive.kind.type) {
      case "tempo":
      case "relativeTempo": {
        const metronome = TmdMusicXMLGenerator.resolveMetronome(directive.state.timeSignature, directive.state.tempo);
        const dotTag = metronome.isDotted ? "<beat-unit-dot/>" : "";
        return `      <direction placement="above">\n        <direction-type><metronome><beat-unit>${metronome.beatUnit}</beat-unit>${dotTag}<per-minute>${metronome.perMinute}</per-minute></metronome></direction-type>\n        <sound tempo="${directive.state.tempo}"/>\n      </direction>\n`;
      }
      case "timeSignature":
        return `      <attributes><time><beats>${directive.kind.beat.count}</beats><beat-type>${directive.kind.beat.noteValue}</beat-type></time></attributes>\n`;
      case "absoluteKey":
        return `      <attributes><key><fifths>${TmdMusicXMLGenerator.keySignatureToFifths(directive.kind.key)}</fifths></key></attributes>\n`;
      case "explicitKey": {
        const { fifths, mode } = PitchMapping.parseKeyModeAndFifths(directive.kind.key);
        return `      <attributes><key><fifths>${fifths}</fifths><mode>${mode}</mode></key></attributes>\n`;
      }
      case "dynamics":
        return `      <direction placement="below"><direction-type><dynamics><${directive.kind.mark}/></dynamics></direction-type></direction>\n`;
      case "relativeKey": {
        const fifths = TmdMusicXMLGenerator.semitoneOffsetToFifths(directive.state.keyOffset);
        return `      <attributes><key><fifths>${fifths}</fifths></key></attributes>\n`;
      }
      case "fixedPitch":
        return `      <attributes><key><fifths>0</fifths></key></attributes>\n`;
      case "breathMark":
        return "";
    }
  }

  private static generatePercussionXML(pattern: string, duration: number, divisions: number): string {
    const strokes = PercussionStroke.parse(pattern);
    if (strokes.length === 0) {
      return TmdMusicXMLGenerator.decomposeDivisions(duration, divisions)
        .map((chunkDur) => TmdMusicXMLGenerator.generateRestXML(chunkDur, divisions))
        .join("");
    }
    const count = strokes.length;
    const base = Math.floor(duration / count);
    const remainder = duration % count;
    let xml = "";
    strokes.forEach((stroke, i) => {
      const pos = stroke.unpitchedDisplayPosition;
      const noteDur = base + (i < remainder ? 1 : 0);
      for (const chunkDur of TmdMusicXMLGenerator.decomposeDivisions(noteDur, divisions)) {
        xml += `      <note>\n        <unpitched>\n          <display-step>${pos.step}</display-step>\n          <display-octave>${pos.octave}</display-octave>\n        </unpitched>\n        <duration>${chunkDur}</duration>\n`;
        xml += TmdMusicXMLGenerator.generateDurationElementsXML(chunkDur, divisions);
        xml += `      </note>\n`;
      }
    });
    return xml;
  }

  private static generateAttributesXML(sheet: Sheet, instrument: string, divisions: number, initialBeat?: Beat): string {
    const beat = initialBeat ?? sheet.beat;
    const speed = sheet.speed > 0 ? sheet.speed : 120;
    const initialMetronome = TmdMusicXMLGenerator.resolveMetronome(beat, speed);
    const dotTag = initialMetronome.isDotted ? "\n            <beat-unit-dot/>" : "";
    const key = sheet.declaredKey || sheet.keySignature.toString();
    const { fifths, mode } = PitchMapping.parseKeyModeAndFifths(key);
    const modeTag = sheet.declaredKey ? `<mode>${mode}</mode>` : "";
    return `      <attributes>\n        <divisions>${divisions}</divisions>\n        <key>\n          <fifths>${fifths}</fifths>${modeTag}\n        </key>\n        <time>\n          <beats>${beat.count}</beats>\n          <beat-type>${beat.noteValue}</beat-type>\n        </time>\n${TmdMusicXMLGenerator.generateClefXML(instrument, sheet)}      </attributes>\n      <direction placement="above">\n        <direction-type>\n          <metronome>\n            <beat-unit>${initialMetronome.beatUnit}</beat-unit>${dotTag}\n            <per-minute>${initialMetronome.perMinute}</per-minute>\n          </metronome>\n        </direction-type>\n        <sound tempo="${Math.round(speed)}"/>\n      </direction>\n`;
  }

  private static generateNoteXML(
    note: Note,
    duration: number,
    divisions: number,
    keyOffset: number,
    tieStart = false,
    tieStop = false,
    isChord = false,
    accidentalText?: string,
    lyrics?: PlaybackLyric[],
    breathMark = false
  ): string {
    const { step, alter, octave } = TmdMusicXMLGenerator.pitchToStepAlterOctave(note, keyOffset);
    let xml = `      <note>\n`;
    if (isChord) {
      xml += `        <chord/>\n`;
    }
    xml += `        <pitch>\n          <step>${step}</step>\n`;
    if (alter !== 0) {
      xml += `          <alter>${alter}</alter>\n`;
    }
    xml += `          <octave>${octave}</octave>\n        </pitch>\n        <duration>${duration}</duration>\n`;
    if (tieStop) {
      xml += `        <tie type="stop"/>\n`;
    }
    if (tieStart) {
      xml += `        <tie type="start"/>\n`;
    }
    xml += TmdMusicXMLGenerator.generateDurationElementsXML(duration, divisions, accidentalText);
    if (tieStart || tieStop) {
      xml += `        <notations>\n`;
      if (tieStop) {
        xml += `          <tied type="stop"/>\n`;
      }
      if (tieStart) {
        xml += `          <tied type="start"/>\n`;
      }
      if (breathMark) {
        xml += `          <articulations><breath-mark/></articulations>\n`;
      }
      xml += `        </notations>\n`;
    } else if (breathMark) {
      xml += `        <notations><articulations><breath-mark/></articulations></notations>\n`;
    }
    if (lyrics && lyrics.length > 0) {
      for (const lyr of lyrics) {
        const num = lyr.stanza ?? 1;
        if (lyr.kind === "syllable") {
          const textContent =
            lyr.isHyphenated && lyr.rawText.endsWith("-")
              ? lyr.rawText.slice(0, -1)
              : lyr.rawText;
          const syllabic = lyr.syllabic ?? "single";
          xml += `        <lyric number="${num}">\n`;
          xml += `          <syllabic>${syllabic}</syllabic>\n`;
          xml += `          <text>${TmdMusicXMLGenerator.escapeXML(textContent)}</text>\n`;
          if (lyr.melismaStart) {
            xml += `          <extend type="start"/>\n`;
          }
          xml += `        </lyric>\n`;
        } else if (lyr.kind === "tie") {
          xml += `        <lyric number="${num}">\n`;
          xml += `          <extend type="continue"/>\n`;
          xml += `        </lyric>\n`;
        }
      }
    }
    xml += `      </note>\n`;
    return xml;
  }

  private static generateChordXML(
    chord: ChordSymbol,
    duration: number,
    divisions: number,
    keyOffset: number,
    emitRestNote = true
  ): string {
    const spelledRoot = PitchMapping.spellChordRoot(chord.root, keyOffset);
    const rootStep = spelledRoot.step;
    const rootAlter = spelledRoot.alter;

    let kindValue = "other";
    const kindText = chord.toString();
    switch (chord.quality) {
      case "major": kindValue = "major"; break;
      case "minor": kindValue = "minor"; break;
      case "dominant7": kindValue = "dominant"; break;
      case "major7": kindValue = "major-seventh"; break;
      case "minor7": kindValue = "minor-seventh"; break;
      case "diminished": kindValue = "diminished"; break;
      case "halfDiminished": kindValue = "half-diminished"; break;
      case "augmented": kindValue = "augmented"; break;
      case "suspended": kindValue = "suspended-fourth"; break;
      case "power": kindValue = "power"; break;
      default: kindValue = "other"; break;
    }

    let xml = `      <harmony>\n        <root>\n          <root-step>${TmdMusicXMLGenerator.escapeXML(rootStep)}</root-step>\n`;
    if (rootAlter !== 0) {
      xml += `          <root-alter>${rootAlter}</root-alter>\n`;
    }
    xml += `        </root>\n        <kind text="${TmdMusicXMLGenerator.escapeXML(kindText)}">${kindValue}</kind>\n`;

    if (chord.bass) {
      const spelledBass = PitchMapping.spellChordRoot(chord.bass, keyOffset);
      const bassStep = spelledBass.step;
      const bassAlter = spelledBass.alter;
      xml += `        <bass>\n          <bass-step>${TmdMusicXMLGenerator.escapeXML(bassStep)}</bass-step>\n`;
      if (bassAlter !== 0) {
        xml += `          <bass-alter>${bassAlter}</bass-alter>\n`;
      }
      xml += `        </bass>\n`;
    }

    xml += `      </harmony>\n`;
    if (emitRestNote) {
      xml += `      <note>\n        <rest/>\n        <duration>${duration}</duration>\n`;
      xml += TmdMusicXMLGenerator.generateDurationElementsXML(duration, divisions);
      xml += `      </note>\n`;
    }
    return xml;
  }

  private static pitchToStepAlterOctave(note: Note, keyOffset: number): { step: string; alter: number; octave: number } {
    const spelled = PitchMapping.spellNote(note, keyOffset);
    return { step: spelled.step, alter: spelled.alter, octave: Math.min(9, Math.max(0, spelled.octave)) };
  }

  private static keySignatureToFifths(key: string): number {
    return PitchMapping.parseKeyModeAndFifths(key).fifths;
  }

  private static escapeXML(str: string): string {
    return str
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");
  }
}
