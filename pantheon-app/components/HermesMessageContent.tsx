import React, { useEffect, useMemo, useState } from 'react';
import { Platform, ScrollView, Text, View } from 'react-native';
import { WebView } from 'react-native-webview';
import { NoteRenderer } from './NoteRenderer';
import {
  formatLatexFormula,
  autoWrapLatexMath,
  parseMathSegments,
  renderTextWithScripts,
} from './MathText';
import {
  buildHermesHtmlDocument,
  hasRichMathOrTables,
  HermesBlock,
  parseHermesMarkdownBlocks,
  TableAlignment,
} from '../lib/hermesMarkdown';
import { F } from './Theme';

export { formatLatexFormula as formatLatexMath, autoWrapLatexMath };

/**
 * Extracts clean human-readable text & LaTeX from structured note JSON or <PLX> blocks
 * so context prompts and previews never leak raw JSON arrays.
 */
export function extractReadableQuestionText(raw: string): string {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed
          .map((block: any) => {
            if (!block) return '';
            if (typeof block === 'string') return block;
            if (typeof block.content === 'string') return block.content;
            if (typeof block.text === 'string') return block.text;
            if (Array.isArray(block.items)) return block.items.join('\n');
            if (Array.isArray(block.rows)) {
              return block.rows.map((r: any) => (Array.isArray(r) ? r.join(' | ') : String(r))).join('\n');
            }
            return '';
          })
          .filter(Boolean)
          .join('\n');
      }
    } catch {
      // Not valid JSON, continue as normal string
    }
  }

  if (trimmed.includes('<PLX>') || trimmed.includes('</PLX>')) {
    return trimmed
      .replace(/<\/?PLX>/g, '')
      .replace(/![A-Z]+\[/g, '')
      .replace(/\]/g, ' ')
      .trim();
  }

  return trimmed;
}

function estimateVisualCellLength(cell: string): number {
  return String(cell || '')
    .replace(/\$|\\[a-zA-Z]+|[{}]/g, '')
    .trim().length;
}

export const HermesMessageContent = React.memo(function HermesMessageContent({
  content,
  C,
  isStreaming = false,
}: {
  content: string;
  C: any;
  isStreaming?: boolean;
}) {
  const [webViewReady, setWebViewReady] = useState(false);
  const [webViewHeight, setWebViewHeight] = useState(140);

  const isStructuredNote = useMemo(() => {
    if (!content) return false;
    if (content.includes('<PLX>') || content.includes('</PLX>')) return true;
    try {
      const parsed = JSON.parse(content);
      return Array.isArray(parsed);
    } catch {
      return false;
    }
  }, [content]);

  const blocks: HermesBlock[] = useMemo(() => {
    if (!content || isStructuredNote) return [];
    return parseHermesMarkdownBlocks(content);
  }, [content, isStructuredNote]);

  const shouldUseRichWebView = useMemo(() => {
    if (isStreaming || isStructuredNote || Platform.OS === 'web') return false;
    return hasRichMathOrTables(blocks);
  }, [isStreaming, isStructuredNote, blocks]);

  const htmlDocument = useMemo(() => {
    if (!shouldUseRichWebView) return '';
    return buildHermesHtmlDocument(content, C);
  }, [shouldUseRichWebView, content, C]);

  useEffect(() => {
    if (!shouldUseRichWebView) {
      setWebViewReady(false);
    }
  }, [shouldUseRichWebView, htmlDocument]);

  if (isStructuredNote) {
    return (
      <NoteRenderer
        content={content}
        bgOverride={C.surface}
        paddingOverride="14px 18px"
        inkOverride={C.ink}
      />
    );
  }

  const renderMathAwareChunk = (
    chunkText: string,
    keyPrefix: string,
    baseFontSize: number,
    isBoldContext: boolean,
    isItalicContext: boolean
  ) => {
    const segments = parseMathSegments(chunkText);
    return segments.map((seg, sIdx) => {
      if (!seg.text) return null;
      const segKey = `${keyPrefix}-seg-${sIdx}`;
      if (seg.isMath) {
        return (
          <Text
            key={segKey}
            style={{
              fontFamily: F.bold,
              fontStyle: isItalicContext ? 'italic' : 'normal',
              color: C.activeText || C.ink,
              fontSize: baseFontSize,
              letterSpacing: 0.3,
            }}
          >
            {renderTextWithScripts(seg.text, segKey, baseFontSize)}
          </Text>
        );
      }
      return (
        <Text
          key={segKey}
          style={{
            fontFamily: isBoldContext ? F.bold : F.body,
            fontStyle: isItalicContext ? 'italic' : 'normal',
            color: C.ink,
          }}
        >
          {renderTextWithScripts(seg.text, segKey, baseFontSize)}
        </Text>
      );
    });
  };

  const renderFormattedText = (text: string, keyPrefix: string, textStyle: any) => {
    const baseFontSize = textStyle?.fontSize || 14.5;
    const isHeadingBold = textStyle?.fontFamily === F.bold;

    const mathTokens: string[] = [];
    const codeTokens: string[] = [];

    let tokenized = text.replace(/`([^`\n]+)`/g, (_, code) => {
      const id = codeTokens.length;
      codeTokens.push(code);
      return `@@HRM_CODE_${id}@@`;
    });

    tokenized = tokenized.replace(
      /(\$\$[^\$\n]+?\$\$|\$[^\$\n]+?\$|\\\[[^\n]+?\\\]|\\\([^\n]+?\\\))/g,
      (match) => {
        const id = mathTokens.length;
        mathTokens.push(match);
        return `@@HRM_MATH_${id}@@`;
      }
    );

    const restoreMathTokens = (str: string): string =>
      str.replace(/@@HRM_MATH_(\d+)@@/g, (_, id) => mathTokens[Number(id)] || '');

    const parts = tokenized.split(/(@@HRM_CODE_\d+@@|\*\*[\s\S]+?\*\*|\*[^*\n]+?\*)/g);

    return (
      <Text key={keyPrefix} style={textStyle}>
        {parts.map((part, idx) => {
          if (!part) return null;
          const partKey = `${keyPrefix}-${idx}`;

          const codeMatch = part.match(/^@@HRM_CODE_(\d+)@@$/);
          if (codeMatch) {
            const rawCode = codeTokens[Number(codeMatch[1])] || '';
            const looksLikeLatex =
              /\\(?:frac|dfrac|tfrac|sqrt|alpha|beta|gamma|delta|theta|lambda|pi|sigma|omega|nu|mu|int|sum|prod|lim|pm|times|div|cdot|leq|geq|neq|approx|equiv|rightarrow|to|implies|iff|in|subset|cup|cap)\b|\^\{|_\{/.test(
                rawCode
              );
            if (looksLikeLatex) {
              const formattedCodeMath = formatLatexFormula(rawCode);
              return (
                <Text
                  key={partKey}
                  style={{
                    fontFamily: F.bold,
                    backgroundColor: C.tabBg,
                    color: C.activeText || C.ink,
                    paddingHorizontal: 4,
                    borderRadius: 4,
                    fontSize: baseFontSize,
                  }}
                >
                  {renderTextWithScripts(formattedCodeMath, partKey, baseFontSize)}
                </Text>
              );
            }
            return (
              <Text
                key={partKey}
                style={{
                  fontFamily: 'monospace',
                  backgroundColor: C.tabBg,
                  color: C.activeText || C.ink,
                  paddingHorizontal: 4,
                  borderRadius: 3,
                  fontSize: Math.max(12, baseFontSize - 1),
                }}
              >
                {rawCode}
              </Text>
            );
          }

          if (part.startsWith('**') && part.endsWith('**') && part.length >= 4) {
            const innerBold = restoreMathTokens(part.slice(2, -2));
            return (
              <Text key={partKey} style={{ fontFamily: F.bold, color: C.ink }}>
                {renderMathAwareChunk(innerBold, partKey, baseFontSize, true, false)}
              </Text>
            );
          }

          if (part.startsWith('*') && part.endsWith('*') && part.length >= 3) {
            const innerItalic = restoreMathTokens(part.slice(1, -1));
            return (
              <Text key={partKey} style={{ fontStyle: 'italic', color: C.ink }}>
                {renderMathAwareChunk(innerItalic, partKey, baseFontSize, isHeadingBold, true)}
              </Text>
            );
          }

          const restoredPlain = restoreMathTokens(part);
          return renderMathAwareChunk(restoredPlain, partKey, baseFontSize, isHeadingBold, false);
        })}
      </Text>
    );
  };

  const renderDisplayMathCard = (rawFormula: string, key: string | number) => {
    const formattedFormula = formatLatexFormula(rawFormula);
    if (!formattedFormula) return null;
    return (
      <View
        key={key}
        style={{
          marginVertical: 8,
          paddingVertical: 11,
          paddingHorizontal: 14,
          backgroundColor: C.bg,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: C.border,
          alignSelf: 'stretch',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <Text
          style={{
            fontFamily: F.bold,
            fontSize: 15.5,
            color: C.ink,
            letterSpacing: 0.4,
            textAlign: 'center',
            lineHeight: 24,
          }}
        >
          {renderTextWithScripts(formattedFormula, `disp-${key}`, 15.5)}
        </Text>
      </View>
    );
  };

  const renderNativeTable = (
    headers: string[],
    alignments: TableAlignment[],
    rows: string[][],
    key: string | number
  ) => {
    const colCount = Math.max(1, headers.length);
    const maxLengths = headers.map((h, colIdx) => {
      let max = estimateVisualCellLength(h);
      for (const r of rows) {
        max = Math.max(max, estimateVisualCellLength(r[colIdx] || ''));
      }
      return max;
    });

    const isTwoColSymbolDesc = colCount === 2 && maxLengths[0] <= 14 && maxLengths[1] > 18;
    const colWidths = maxLengths.map((len, idx) => {
      if (colCount === 1) return 260;
      if (isTwoColSymbolDesc) {
        return idx === 0 ? Math.max(76, Math.min(118, len * 8 + 26)) : 220;
      }
      return Math.max(82, Math.min(190, len * 7.5 + 24));
    });

    const getCellAlign = (idx: number): 'left' | 'center' | 'right' => alignments[idx] || 'left';
    const headerBg = C.tabBg || C.activeBg;
    const zebraBg = 'rgba(128, 128, 165, 0.06)';

    return (
      <View
        key={key}
        style={{
          marginVertical: 10,
          borderRadius: 12,
          borderWidth: 1,
          borderColor: C.border,
          backgroundColor: C.bg,
          overflow: 'hidden',
        }}
      >
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ flexGrow: 1, minWidth: '100%' }}
        >
          <View style={{ flex: 1, minWidth: '100%' }}>
            {/* Header Row */}
            <View
              style={{
                flexDirection: 'row',
                backgroundColor: headerBg,
                borderBottomWidth: 1.5,
                borderBottomColor: C.border,
              }}
            >
              {headers.map((header, cIdx) => {
                const flexStyle =
                  isTwoColSymbolDesc && cIdx === 1
                    ? { flex: 1, minWidth: colWidths[cIdx] }
                    : isTwoColSymbolDesc && cIdx === 0
                    ? { width: colWidths[cIdx], flexShrink: 0 }
                    : { flex: 1, minWidth: colWidths[cIdx] };

                return (
                  <View
                    key={`th-${cIdx}`}
                    style={[
                      flexStyle,
                      {
                        paddingVertical: 9,
                        paddingHorizontal: 10,
                        borderRightWidth: cIdx < colCount - 1 ? 1 : 0,
                        borderRightColor: C.border,
                        justifyContent: 'center',
                      },
                    ]}
                  >
                    {renderFormattedText(header, `th-${key}-${cIdx}`, {
                      fontFamily: F.bold,
                      fontSize: 12.5,
                      lineHeight: 18,
                      color: C.ink,
                      textAlign: getCellAlign(cIdx),
                    })}
                  </View>
                );
              })}
            </View>

            {/* Body Rows */}
            {rows.map((row, rIdx) => {
              const isLast = rIdx === rows.length - 1;
              return (
                <View
                  key={`tr-${rIdx}`}
                  style={{
                    flexDirection: 'row',
                    backgroundColor: rIdx % 2 === 1 ? zebraBg : 'transparent',
                    borderBottomWidth: isLast ? 0 : 1,
                    borderBottomColor: C.border,
                  }}
                >
                  {headers.map((_, cIdx) => {
                    const flexStyle =
                      isTwoColSymbolDesc && cIdx === 1
                        ? { flex: 1, minWidth: colWidths[cIdx] }
                        : isTwoColSymbolDesc && cIdx === 0
                        ? { width: colWidths[cIdx], flexShrink: 0 }
                        : { flex: 1, minWidth: colWidths[cIdx] };

                    return (
                      <View
                        key={`td-${rIdx}-${cIdx}`}
                        style={[
                          flexStyle,
                          {
                            paddingVertical: 8,
                            paddingHorizontal: 10,
                            borderRightWidth: cIdx < colCount - 1 ? 1 : 0,
                            borderRightColor: C.border,
                            justifyContent: 'center',
                          },
                        ]}
                      >
                        {renderFormattedText(row[cIdx] || '', `td-${key}-${rIdx}-${cIdx}`, {
                          fontFamily: cIdx === 0 ? F.bold : F.body,
                          fontSize: 13.5,
                          lineHeight: 20,
                          color: cIdx === 0 ? C.ink : C.inkMid || C.ink,
                          textAlign: getCellAlign(cIdx),
                        })}
                      </View>
                    );
                  })}
                </View>
              );
            })}
          </View>
        </ScrollView>
      </View>
    );
  };

  const renderNativeContent = () => (
    <View style={{ width: '100%', paddingHorizontal: 13, paddingVertical: 11 }}>
      {blocks.map((block, bIdx) => {
        switch (block.type) {
          case 'spacer':
            return <View key={bIdx} style={{ height: 5 }} />;
          case 'hr':
            return (
              <View
                key={bIdx}
                style={{
                  height: 1,
                  backgroundColor: C.border,
                  marginVertical: 9,
                }}
              />
            );
          case 'heading': {
            const fontSize = block.level === 1 ? 16.5 : block.level === 2 ? 15.5 : 14.5;
            return (
              <View key={bIdx} style={{ marginBottom: 5, marginTop: block.level <= 2 ? 6 : 3 }}>
                {renderFormattedText(block.text, `h-${bIdx}`, {
                  fontFamily: F.bold,
                  fontSize,
                  lineHeight: fontSize + 7,
                  color: C.ink,
                })}
              </View>
            );
          }
          case 'display_math':
            return renderDisplayMathCard(block.formula, `dm-${bIdx}`);
          case 'table':
            return renderNativeTable(block.headers, block.alignments, block.rows, `tbl-${bIdx}`);
          case 'code':
            return (
              <View
                key={bIdx}
                style={{
                  marginVertical: 6,
                  padding: 10,
                  borderRadius: 10,
                  backgroundColor: C.bg,
                  borderWidth: 1,
                  borderColor: C.border,
                }}
              >
                <Text style={{ fontFamily: 'monospace', fontSize: 12.5, color: C.ink }}>
                  {block.code}
                </Text>
              </View>
            );
          case 'blockquote':
            return (
              <View
                key={bIdx}
                style={{
                  borderLeftWidth: 3,
                  borderLeftColor: C.activeText || C.ink,
                  paddingLeft: 10,
                  paddingVertical: 2,
                  marginVertical: 4,
                }}
              >
                {renderFormattedText(block.text, `bq-${bIdx}`, {
                  fontFamily: F.body,
                  fontSize: 14.5,
                  lineHeight: 22,
                  color: C.inkMid || C.ink,
                })}
              </View>
            );
          case 'bullet_list':
            return (
              <View key={bIdx} style={{ marginVertical: 2 }}>
                {block.items.map((item, iIdx) => (
                  <View
                    key={iIdx}
                    style={{
                      flexDirection: 'row',
                      alignItems: 'flex-start',
                      marginBottom: 4,
                      paddingLeft: 4 + Math.min(item.indent * 4, 24),
                    }}
                  >
                    <Text
                      style={{
                        color: C.activeText || C.ink,
                        fontSize: 15,
                        marginRight: 6,
                        lineHeight: 22,
                      }}
                    >
                      •
                    </Text>
                    <View style={{ flex: 1 }}>
                      {renderFormattedText(item.text, `bl-${bIdx}-${iIdx}`, {
                        fontFamily: F.body,
                        fontSize: 14.5,
                        lineHeight: 22,
                        color: C.ink,
                      })}
                    </View>
                  </View>
                ))}
              </View>
            );
          case 'numbered_list':
            return (
              <View key={bIdx} style={{ marginVertical: 2 }}>
                {block.items.map((item, iIdx) => (
                  <View
                    key={iIdx}
                    style={{
                      flexDirection: 'row',
                      alignItems: 'flex-start',
                      marginBottom: 4,
                      paddingLeft: 4,
                    }}
                  >
                    <Text
                      style={{
                        fontFamily: F.bold,
                        color: C.inkMid || C.ink,
                        fontSize: 14,
                        marginRight: 6,
                        lineHeight: 22,
                      }}
                    >
                      {item.label}.
                    </Text>
                    <View style={{ flex: 1 }}>
                      {renderFormattedText(item.text, `nl-${bIdx}-${iIdx}`, {
                        fontFamily: F.body,
                        fontSize: 14.5,
                        lineHeight: 22,
                        color: C.ink,
                      })}
                    </View>
                  </View>
                ))}
              </View>
            );
          case 'paragraph':
            return (
              <View key={bIdx} style={{ marginBottom: 4 }}>
                {renderFormattedText(block.text, `p-${bIdx}`, {
                  fontFamily: F.body,
                  fontSize: 14.5,
                  lineHeight: 22,
                  color: C.ink,
                })}
              </View>
            );
          default:
            return null;
        }
      })}
    </View>
  );

  if (!shouldUseRichWebView) {
    return renderNativeContent();
  }

  return (
    <View style={{ width: '100%', overflow: 'hidden' }}>
      {!webViewReady && renderNativeContent()}
      <View
        style={
          webViewReady
            ? { width: '100%', height: webViewHeight }
            : {
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                height: 220,
                opacity: 0,
              }
        }
        pointerEvents={webViewReady ? 'auto' : 'none'}
      >
        <WebView
          originWhitelist={['*']}
          source={{ html: htmlDocument }}
          style={{ flex: 1, backgroundColor: 'transparent' }}
          scrollEnabled={false}
          nestedScrollEnabled={true}
          showsVerticalScrollIndicator={false}
          showsHorizontalScrollIndicator={false}
          overScrollMode="never"
          javaScriptEnabled={true}
          domStorageEnabled={true}
          onMessage={(event) => {
            try {
              const data = JSON.parse(event.nativeEvent.data);
              if (typeof data?.height === 'number' && data.height > 0) {
                const nextH = Math.ceil(data.height) + 2;
                setWebViewHeight((prev) => (Math.abs(prev - nextH) >= 2 ? nextH : prev));
                if (data.type === 'ready' || !webViewReady) {
                  setWebViewReady(true);
                }
              }
            } catch {}
          }}
        />
      </View>
    </View>
  );
});
