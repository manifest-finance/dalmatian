// CloudWatch Embedded Metric Format for Dalmatian's own telemetry. One JSON line per value;
// CloudWatch turns it into a metric in the namespace infra/ names (LOOKOUT_METRIC_NAMESPACE,
// "Lookout/lookout-<env>"). Dimensions must be low-cardinality labels: never a team, monitor,
// alert or request id. The router keeps its own Lookout/AlertPath emitter (src/alerts/metrics.ts).

export type MetricUnit = "Count" | "Seconds" | "None";

/** Records one value. A no-op when no namespace is configured (local runs and tests). */
export type Gauge = (name: string, dimensions: Record<string, string>, value: number, unit?: MetricUnit) => void;

export const noGauge: Gauge = () => {};

export function emfGauge(namespace: string, write: (line: string) => void = (l) => console.log(l)): Gauge {
  return (name, dimensions, value, unit = "None") => {
    write(
      JSON.stringify({
        _aws: {
          Timestamp: Date.now(),
          CloudWatchMetrics: [
            { Namespace: namespace, Dimensions: [Object.keys(dimensions)], Metrics: [{ Name: name, Unit: unit }] },
          ],
        },
        ...dimensions,
        [name]: value,
      }),
    );
  };
}

/** The deployed emitter: EMF into LOOKOUT_METRIC_NAMESPACE, or nothing when it is unset. */
export function gaugeFromEnv(env: Record<string, string | undefined>): Gauge {
  const ns = env.LOOKOUT_METRIC_NAMESPACE;
  return ns ? emfGauge(ns) : noGauge;
}
