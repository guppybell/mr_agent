// Types for scripts/check-provenance.mjs, so test/provenance.test.ts can import the plain-JS
// script under strict TypeScript. (tsc has no --allowJs in tsconfig.base.json.)
export interface CheckResult {
  ok: boolean;
  problems: string[];
}
export declare function checkPins(texts: Record<string, string>): CheckResult;
export declare function checkLock(lockText: string): CheckResult;
export declare function checkAttestation(json: unknown): CheckResult;
export declare function main(
  argv?: string[],
  log?: (line: string) => void,
): Promise<0 | 1>;