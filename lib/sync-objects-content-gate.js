'use strict';

// Native CLI host boundary. No platform detection or manual override is
// inferred from Internet access. The shared P3 scheduler is ported separately.
function cloudAllowed(signals = {}) {
  if (!signals || signals.validatedInternet !== true) return false;
  if (signals.confirmedWifi === true) return true;
  if (signals.confirmedCharging !== true) return false;
  if (signals.allowChargingCellular !== false) return true;
  return signals.cellularRoute === false;
}
module.exports = {cloudAllowed};
