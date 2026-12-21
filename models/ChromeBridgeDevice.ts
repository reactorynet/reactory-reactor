import mongoose, { Document, Schema } from 'mongoose';

/**
 * A Chrome device that has completed the bridge pairing flow and may connect to
 * `/reactor-chrome/bridge` with its device token.
 *
 * One device belongs to exactly one user (userId). The token is never stored in
 * clear — only its sha256 hash. Revoking sets `revokedAt`; the gateway rejects a
 * revoked device on the next `hello`.
 */
export interface IChromeBridgeDeviceDocument extends Document {
  userId: string;
  deviceId: string;
  label: string;
  tokenHash: string;
  browser?: string;
  profile?: string;
  createdAt: Date;
  lastSeenAt?: Date;
  revokedAt?: Date;
}

const ChromeBridgeDeviceSchema = new Schema<IChromeBridgeDeviceDocument>(
  {
    userId: { type: String, required: true, index: true },
    deviceId: { type: String, required: true, unique: true, index: true },
    label: { type: String, default: 'Chrome' },
    tokenHash: { type: String, required: true },
    browser: { type: String },
    profile: { type: String },
    lastSeenAt: { type: Date },
    revokedAt: { type: Date },
  },
  {
    collection: 'reactor_chrome_devices',
    timestamps: true,
  },
);

const ChromeBridgeDeviceModel = mongoose.model<IChromeBridgeDeviceDocument>(
  'ChromeBridgeDevice',
  ChromeBridgeDeviceSchema,
);

export default ChromeBridgeDeviceModel;
