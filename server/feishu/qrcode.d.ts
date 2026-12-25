// The one call used. @types/qrcode pulls in Node's types in an order that breaks `setTimeout().unref()` elsewhere.
declare module "qrcode" {
  /** A PNG as a data URL. */
  export function toDataURL(text: string, options: { errorCorrectionLevel: "L"; scale: number }): Promise<string>;
}
