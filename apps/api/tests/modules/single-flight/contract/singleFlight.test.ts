import { createSingleFlight } from '../../../../src/lib/singleFlight';

describe('single-flight operations', () => {
  it('shares one in-flight operation per key and allows a later retry', async () => {
    const run = createSingleFlight<string, string>();
    let finish!: (value: string) => void;
    const operation = jest.fn(() => new Promise<string>((resolve) => { finish = resolve; }));

    const first = run('user-1', operation);
    const second = run('user-1', operation);
    expect(operation).toHaveBeenCalledTimes(1);

    finish('result');
    await expect(Promise.all([first, second])).resolves.toEqual(['result', 'result']);

    const laterOperation = jest.fn(async () => 'later');
    await expect(run('user-1', laterOperation)).resolves.toBe('later');
    expect(operation).toHaveBeenCalledTimes(1);
    expect(laterOperation).toHaveBeenCalledTimes(1);
  });
});
