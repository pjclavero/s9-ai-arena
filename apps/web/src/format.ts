/** «1 batalla», «3 batallas». */
export const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
