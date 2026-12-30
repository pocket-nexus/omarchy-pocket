// What Phone and Messages ask of each other, filled in where both are known
// (apps.ts), so that neither module imports the other.
export const APPS = {
  /** the Contacts page with a new contact for a number */
  addContact(_number: string) {},
  /** Messages at the conversation with a number */
  writeTo(_number: string) {},
};
