import { scrubText } from '@chq/shared';

export interface ScrubConfig {
  patterns: string[];
  replacement: string;
}

export class Scrubber {
  private readonly regexes: RegExp[] | null;
  private readonly replacement: string;

  constructor(config?: Partial<ScrubConfig>) {
    this.replacement = config?.replacement ?? '[REDACTED]';
    this.regexes = config?.patterns ? config.patterns.map((p) => new RegExp(p, 'g')) : null;
  }

  scrub(text: string): string {
    if (!this.regexes) return scrubText(text, this.replacement);
    let result = text;
    for (const regex of this.regexes) {
      regex.lastIndex = 0;
      result = result.replace(regex, this.replacement);
    }
    return result;
  }
}
