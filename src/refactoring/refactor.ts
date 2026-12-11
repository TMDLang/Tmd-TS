import { formatParagraph,formatSheet } from "../syntax/format.js";
import { TmdParser } from "../syntax/parser.js";
import {
  Entry,
  KeySignature,
  PitchMapping,
  ScaleDegree,
  scaleDegreeSemitoneOffset,
  Sheet,
  UnitGroup,
} from "../syntax/types.js";
import { TmdRefactorError } from "./errors.js";
import {
  classifyTopLevelLine,
  findInlineCommentStart,
  formatLine,
  formatMusicalUnits,
  parseGridSubdivisionLine,
  parseLyricStanzaIndex,
  reindentBlockComment,
  type TopLevelBlockKind,
} from "./format_helpers.js";
import type { TmdGridTarget } from "./grid.js";
import { doubleGrid, halveGrid, optimizeGrid } from "./grid.js";
import type { TmdDuplicateTrackOptions, TmdHarmonyOptions } from "./tracks.js";
import {
  duplicateTrack,
  extractInstrument,
  generateHarmony,
  inlineOrders,
  renameInstrument,
  renameSection,
} from "./tracks.js";
import type { TmdTransposeOptions } from "./transpose.js";
import { transposeSource } from "./transpose.js";
export { TmdRefactorError } from "./errors.js";


export class TmdRefactor {
  public static format(source: string): string {
    const resultLines: string[] = [];
    const rawLines = source.split(/\r?\n/);
    let inProgramBlock = false;
    let indentLevel = 0;
    let lastBlockKind: TopLevelBlockKind | null = null;
    let hasBlankSinceLastBlock = false;
    let inPlaybackFlow = false;
    let activeGridSize: number | undefined;
    const breathState = { seenBreathSinceLastUnit: false };
    let i = 0;

    while (i < rawLines.length) {
      const line = rawLines[i];
      const trimmed = line.trim();

      if (trimmed.includes('"""')) {
        const occurrences = trimmed.split('"""').length - 1;
        if (occurrences % 2 !== 0) {
          inProgramBlock = !inProgramBlock;
        }
        resultLines.push(line);
        i++;
        continue;
      }

      if (inProgramBlock) {
        resultLines.push(line);
        i++;
        continue;
      }

      if (trimmed.length === 0) {
        if (indentLevel > 0) {
          const prevLine = resultLines[resultLines.length - 1] ?? "";
          if (!prevLine.trim().endsWith("{") && prevLine !== "") {
            resultLines.push("");
          }
        } else {
          if (resultLines.length > 0 && resultLines[resultLines.length - 1] !== "") {
            resultLines.push("");
          }
          hasBlankSinceLastBlock = true;
        }
        i++;
        continue;
      }

      const commentIdxForBrace = findInlineCommentStart(trimmed);
      const cleanForBrace = (commentIdxForBrace !== -1 ? trimmed.slice(0, commentIdxForBrace) : trimmed).trim();
      if (cleanForBrace === "}") {
        while (resultLines.length > 0 && resultLines[resultLines.length - 1] === "") {
          resultLines.pop();
        }
        indentLevel = Math.max(0, indentLevel - 1);
        resultLines.push(formatLine(line, indentLevel));
        if (indentLevel === 0) {
          activeGridSize = undefined;
          breathState.seenBreathSinceLastUnit = false;
        }
        if (indentLevel === 0) {
          lastBlockKind = "entry";
          hasBlankSinceLastBlock = false;
          inPlaybackFlow = false;
        }
        i++;
        continue;
      }

      const inlineCommentStart = findInlineCommentStart(line);
      if (
        inlineCommentStart !== -1 &&
        !trimmed.startsWith("/*") &&
        line.indexOf("*/", inlineCommentStart + 2) === -1
      ) {
        let commentEndLine = i;
        let commentEndColumn = -1;
        while (commentEndLine + 1 < rawLines.length) {
          commentEndLine++;
          commentEndColumn = rawLines[commentEndLine].indexOf("*/");
          if (commentEndColumn !== -1) break;
        }

        if (commentEndColumn !== -1) {
          const indentPrefix = "    ".repeat(indentLevel);
          const prefix = formatMusicalUnits(line.slice(0, inlineCommentStart).trim());
          const firstCommentLine = line.slice(inlineCommentStart).trimStart();
          const lastCommentLine = rawLines[commentEndLine];
          const commentContinuation = rawLines
            .slice(i + 1, commentEndLine)
            .map((commentLine) => `${indentPrefix}${commentLine.trimStart()}`);
          const suffix = formatMusicalUnits(
            lastCommentLine.slice(commentEndColumn + 2).trim()
          );

          let formattedPrefix = prefix;
          let formattedSuffix = suffix;
          if (formattedPrefix.length > 0 || formattedSuffix.length > 0) {
            if (!formattedPrefix.startsWith("|")) {
              formattedPrefix = formattedPrefix.length > 0 ? `| ${formattedPrefix}` : "|";
            }
            if (formattedSuffix.length > 0 && !formattedSuffix.endsWith("|")) {
              formattedSuffix = `${formattedSuffix} |`;
            }
          }

          resultLines.push(
            `${indentPrefix}${[formattedPrefix, firstCommentLine]
              .filter((part) => part.length > 0)
              .join(" ")}`
          );
          resultLines.push(...commentContinuation);
          resultLines.push(
            `${indentPrefix}${[`${lastCommentLine.slice(0, commentEndColumn).trimStart()}*/`, formattedSuffix]
              .filter((part) => part.length > 0)
              .join(" ")}`
          );
          i = commentEndLine + 1;
          continue;
        }
      }

      // If line is starting a standalone block comment
      if (trimmed.startsWith("/*")) {
        const commentLines = [line];
        if (!trimmed.includes("*/") || trimmed === "/*") {
          let j = i + 1;
          while (j < rawLines.length) {
            commentLines.push(rawLines[j]);
            if (rawLines[j].includes("*/")) {
              break;
            }
            j++;
          }
          i = j + 1;
        } else {
          i++;
        }
        if (indentLevel === 0 && lastBlockKind === "entry" && !hasBlankSinceLastBlock) {
          if (resultLines.length > 0 && resultLines[resultLines.length - 1] !== "") {
            resultLines.push("");
          }
          hasBlankSinceLastBlock = true;
        }
        const indent = "    ".repeat(indentLevel);
        resultLines.push(...reindentBlockComment(commentLines, indent));
        continue;
      }

      if (indentLevel === 0) {
        const kind = classifyTopLevelLine(trimmed);
        if (kind !== "other") {
          const needsBlank =
            lastBlockKind !== null &&
            (lastBlockKind !== kind || kind === "entry") &&
            !hasBlankSinceLastBlock;
          if (needsBlank && resultLines.length > 0 && resultLines[resultLines.length - 1] !== "") {
            resultLines.push("");
          }
          lastBlockKind = kind;
          hasBlankSinceLastBlock = false;
        }

        if (kind === "playback") {
          const playbackIndent = inPlaybackFlow ? 1 : 0;
          resultLines.push(formatLine(line, playbackIndent));
          inPlaybackFlow = !trimmed.endsWith("->#");
          i++;
          continue;
        } else {
          if (inPlaybackFlow) {
            resultLines.push(formatLine(line, 1, false, true));
            i++;
            continue;
          }
          inPlaybackFlow = false;
        }
      }

      const firstStanzaIdx = parseLyricStanzaIndex(trimmed);
      if (firstStanzaIdx !== undefined) {
        const lyricBlock: { stanzaIdx: number; text: string }[] = [];
        let j = i;
        while (j < rawLines.length) {
          const subTrimmed = rawLines[j].trim();
          const stanzaIdx = parseLyricStanzaIndex(subTrimmed);
          if (stanzaIdx === undefined) break;
          lyricBlock.push({
            stanzaIdx,
            text: formatLine(rawLines[j], indentLevel),
          });
          j++;
        }
        lyricBlock.sort((a, b) => a.stanzaIdx - b.stanzaIdx);
        for (const item of lyricBlock) {
          resultLines.push(item.text);
        }
        i = j;
        continue;
      }

      if (indentLevel > 0) {
        const gridSize = parseGridSubdivisionLine(trimmed);
        if (gridSize !== undefined) {
          activeGridSize = gridSize;
        }
      }
      const formattedLine = formatLine(
        line,
        indentLevel,
        indentLevel > 0 && (activeGridSize ?? 4) <= 32,
        false,
        indentLevel > 0 ? breathState : undefined,
      );
      if (formattedLine.trim().length > 0) {
        resultLines.push(formattedLine);
      }

      if (cleanForBrace.endsWith("{")) {
        activeGridSize = undefined;
        indentLevel++;
      }
      i++;
    }

    // Clean up excessive empty lines (> 1 consecutive empty line to 1)
    const finalLines: string[] = [];
    let emptyCount = 0;
    for (const l of resultLines) {
      if (l.trim().length === 0) {
        emptyCount++;
        if (emptyCount <= 1) {
          finalLines.push("");
        }
      } else {
        emptyCount = 0;
        finalLines.push(l);
      }
    }

    while (finalLines.length > 0 && finalLines[0] === "") {
      finalLines.shift();
    }
    while (finalLines.length > 0 && finalLines[finalLines.length - 1] === "") {
      finalLines.pop();
    }

    return finalLines.length > 0 ? finalLines.join("\n") + "\n" : "\n";
  }


  public static renameInstrument(source: string, oldInstrument: string, newInstrument: string): string {
    return renameInstrument(source, oldInstrument, newInstrument);
  }

  public static renameSection(source: string, oldSection: string, newSection: string): string {
    return renameSection(source, oldSection, newSection);
  }

  public static extractInstrument(source: string, instrument: string): string {
    return extractInstrument(source, instrument, (formatted) => this.format(formatted));
  }

  public static duplicateTrack(
    source: string,
    sourceInstrument: string,
    targetInstrument: string,
    options?: TmdDuplicateTrackOptions,
  ): string {
    return duplicateTrack(source, sourceInstrument, targetInstrument, options, (formatted) => this.format(formatted));
  }

  public static generateHarmony(
    source: string,
    sourceInstrument: string,
    harmonyInstrument: string,
    options: TmdHarmonyOptions,
  ): string {
    return generateHarmony(source, sourceInstrument, harmonyInstrument, options, (formatted) => this.format(formatted));
  }

  public static inlineOrders(source: string): string {
    return inlineOrders(source, (formatted) => this.format(formatted));
  }
  public static doubleGrid(source: string, target: TmdGridTarget = {}): string {
    return doubleGrid(source, target, (formatted) => this.format(formatted));
  }

  public static halveGrid(source: string, target: TmdGridTarget = {}): string {
    return halveGrid(source, target, (formatted) => this.format(formatted));
  }

  public static optimizeGrid(source: string, target: TmdGridTarget = {}): string {
    return optimizeGrid(source, target, (formatted) => this.format(formatted));
  }
  public static transpose(source: string, options: TmdTransposeOptions): string {
    return transposeSource(source, options, (formatted) => this.format(formatted));
  }
}
