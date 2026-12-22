// Backtest: how often each new or changed monitor would have fired over the
// lookback window. The engine-backed implementation does not exist yet (see the
// architecture doc, "Backtest"), so production reports every monitor as
// unsupported rather than inventing a count.
import type { Monitor, Team } from "./domain/types.js";

export interface BacktestResult {
  name: string;
  supported: boolean;
  matches: number | null;
  samples: string[];
}

export interface Backtester {
  run(team: Team, monitors: Monitor[], lookback: string): Promise<BacktestResult[]>;
}

export class UnsupportedBacktester implements Backtester {
  async run(_team: Team, monitors: Monitor[]): Promise<BacktestResult[]> {
    return monitors.map((m) => ({ name: m.name, supported: false, matches: null, samples: [] }));
  }
}
