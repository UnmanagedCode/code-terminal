// Marks and overrides that change the direction of the text around them, and control characters.
const STEERING = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

// A name or title from an agent or a program, for an attribute or accessible name,
// where no `<bdi>` can hold it apart from the text around it.
export const plainText = (s: string): string => s.replace(STEERING, '');
