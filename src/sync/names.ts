/** The longest file name on the usual file systems, in bytes. */
const MAX_NAME_BYTES = 255;

const encoder = new TextEncoder();

/** `stem` and `end` as one file name. A stem that is too long is cut between two characters. */
export const fileName = (stem: string, end: string): string => {
  let room = MAX_NAME_BYTES - encoder.encode(end).byteLength;
  let name = "";
  for (const character of stem) {
    room -= encoder.encode(character).byteLength;
    if (room < 0) {
      break;
    }
    name += character;
  }
  return name + end;
};
