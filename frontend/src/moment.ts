let last = 0;

// A stamp later than every earlier one on this page, for telling which of two things
// came first. It counts calls: no clock can jump or stand still under it.
export const moment = (): number => ++last;
