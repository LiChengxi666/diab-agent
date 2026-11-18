type Row = Record<string, unknown>;
const object = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);

/** Keep exact glucose observations, without repeatedly feeding ODE state vectors to the model. */
export function goalToolEvidence(name: string, value: unknown): unknown {
  if (name !== 'run_scenario' || !Array.isArray(value) || !value.every(object)) return value;
  const glucose = value.map(point => point.glucoseMgdl).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  return {
    kind: 'synthetic_scenario', patientSpecific: false,
    projection: 'All time/glucose points retained; solver state vectors omitted from conversation.',
    count: value.length,
    minMgdl: glucose.length ? Math.min(...glucose) : null,
    maxMgdl: glucose.length ? Math.max(...glucose) : null,
    points: value.map(point => ({time: point.time, glucoseMgdl: point.glucoseMgdl, cgmMgdl: point.cgmMgdl})),
    inputs: value.filter((point, index) => index === 0 ||
      point.insulinInfusionUPerHour !== value[index - 1].insulinInfusionUPerHour ||
      point.carbsGPerMin !== value[index - 1].carbsGPerMin ||
      point.exercisePercent !== value[index - 1].exercisePercent)
      .map(point => ({time: point.time, insulinInfusionUPerHour: point.insulinInfusionUPerHour,
        carbsGPerMin: point.carbsGPerMin, exercisePercent: point.exercisePercent})),
  };
}
