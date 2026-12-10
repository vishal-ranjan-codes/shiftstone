import type { BrakeAttemptOptions, BrakeAttemptResult } from '../loop-runner/types.js';

export interface BrakeAttemptRecord {
  attempt: number;
  exitCode: number;
  diffHash?: string;
  errorSignature?: string;
  timestamp: string;
}

export interface ExtendedBrakeAttemptOptions extends BrakeAttemptOptions {
  errorSignature?: string;
}

export interface ExtendedBrakeAttemptResult {
  shouldRetry: boolean;
  nextMode?: 'implement' | 'remediate';
  trippedReason?: 'STAGNATION_DETECTED' | 'OSCILLATION_DETECTED' | 'CIRCUIT_BREAKER_TRIPPED';
  error?: string;
  diagnostics?: {
    phaseId: string;
    attempts: number;
    lastDiffHash?: string;
    lastErrorSignature?: string;
    history: BrakeAttemptRecord[];
  };
}

export interface OrchestrationBrakesOptions {
  maxRetries?: number;
  initialAttempts?: Record<string, BrakeAttemptRecord[]>;
}

export class OrchestrationBrakes {
  readonly maxRetries: number;
  private readonly attempts = new Map<string, BrakeAttemptRecord[]>();

  constructor(options: OrchestrationBrakesOptions = {}) {
    this.maxRetries = options.maxRetries ?? 2;
    if (options.initialAttempts) {
      for (const [phaseId, history] of Object.entries(options.initialAttempts)) {
        if (Array.isArray(history)) {
          this.attempts.set(phaseId, history.map((item) => ({ ...item })));
        }
      }
    }
  }

  loadAttempts(phaseId: string, history: BrakeAttemptRecord[]): void {
    this.attempts.set(phaseId, Array.isArray(history) ? history.map((item) => ({ ...item })) : []);
  }

  recordAttempt(phaseId: string, options: ExtendedBrakeAttemptOptions): ExtendedBrakeAttemptResult {
    const history = this.attempts.get(phaseId) || [];
    const attemptNum = history.length + 1;
    const currentEntry: BrakeAttemptRecord = {
      attempt: attemptNum,
      exitCode: options.exitCode,
      diffHash: options.diffHash,
      errorSignature: options.errorSignature,
      timestamp: new Date().toISOString(),
    };
    history.push(currentEntry);
    this.attempts.set(phaseId, history);

    // If exit code is 0, success; no retry needed
    if (options.exitCode === 0) {
      return { shouldRetry: false };
    }

    // Detect zero-progress stagnation (identical diffHash) or error oscillation (identical errorSignature)
    if (history.length >= 2) {
      const prev = history[history.length - 2];
      if (options.diffHash && prev.diffHash && options.diffHash === prev.diffHash) {
        return {
          shouldRetry: false,
          trippedReason: 'STAGNATION_DETECTED',
          error: `Zero-progress detected: consecutive attempts for phase "${phaseId}" produced identical diff hash "${options.diffHash}"`,
          diagnostics: {
            phaseId,
            attempts: attemptNum,
            lastDiffHash: options.diffHash,
            lastErrorSignature: options.errorSignature,
            history: [...history],
          },
        };
      }

      const prev2 = history.length >= 3 ? history[history.length - 3] : null;
      const repeatedError =
        options.errorSignature &&
        ((prev.errorSignature && options.errorSignature === prev.errorSignature) ||
          (prev2?.errorSignature && options.errorSignature === prev2.errorSignature));

      if (repeatedError) {
        return {
          shouldRetry: false,
          trippedReason: 'OSCILLATION_DETECTED',
          error: `Oscillation detected: repeat error signature "${options.errorSignature}" across attempts for phase "${phaseId}"`,
          diagnostics: {
            phaseId,
            attempts: attemptNum,
            lastDiffHash: options.diffHash,
            lastErrorSignature: options.errorSignature,
            history: [...history],
          },
        };
      }
    }

    // Enforce hard ceiling of maxRetries (default 2 retries, so > maxRetries trips)
    if (attemptNum > this.maxRetries) {
      return {
        shouldRetry: false,
        trippedReason: 'CIRCUIT_BREAKER_TRIPPED',
        error: `Circuit breaker tripped for phase "${phaseId}": exceeded maximum retry limit of ${this.maxRetries} attempts`,
        diagnostics: {
          phaseId,
          attempts: attemptNum,
          lastDiffHash: options.diffHash,
          lastErrorSignature: options.errorSignature,
          history: [...history],
        },
      };
    }

    // Transition phase into remediate mode and trigger retry
    return {
      shouldRetry: true,
      nextMode: 'remediate',
    };
  }

  getAttempts(phaseId: string): BrakeAttemptRecord[] {
    return this.attempts.get(phaseId) || [];
  }

  reset(phaseId?: string): void {
    if (phaseId) {
      this.attempts.delete(phaseId);
    } else {
      this.attempts.clear();
    }
  }
}
