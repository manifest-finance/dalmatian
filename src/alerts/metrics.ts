// CloudWatch Embedded Metric Format, with this service's namespace. Properties are log-only (no metric cardinality) and
// spread first so they cannot override the metric.
export function emfMetric(
  name: string,
  dimensions: Record<string, string>,
  value = 1,
  properties: Record<string, unknown> = {},
): void {
  const line = {
    ...properties,
    _aws: {
      Timestamp: Date.now(),
      CloudWatchMetrics: [
        {
          Namespace: "Lookout/AlertPath",
          Dimensions: [Object.keys(dimensions)],
          Metrics: [{ Name: name, Unit: "Count" }],
        },
      ],
    },
    ...dimensions,
    [name]: value,
  };
  console.log(JSON.stringify(line));
}

export type MetricFn = typeof emfMetric;
export const noMetric: MetricFn = () => {};
