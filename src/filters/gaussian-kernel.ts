export function normalizedGaussianKernel(sampleRadius: number, sigma: number): number[] {
  const kernel: number[] = [];
  let sum = 0;

  for (let offset = -sampleRadius; offset <= sampleRadius; offset++) {
    const weight = Math.exp(-(offset * offset) / (2 * sigma * sigma));
    kernel.push(weight);
    sum += weight;
  }

  return kernel.map((weight) => weight / sum);
}
