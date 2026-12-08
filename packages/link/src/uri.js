// Connection strings, parsed. No dependencies, so the web app can validate what an
// operator typed into the Connect panel without loading MAVLink or serialport.

/**
 * Parse a connection string. The forms MAVProxy and live-up.sh accept:
 *
 *   /dev/ttyUSB0:57600  COM3:57600  serial:/dev/ttyACM0:115200   serial port, baud
 *   udpin:0.0.0.0:14550                                          listen for UDP
 *   udp:192.168.1.10:14550  udpout:…                             send UDP to
 *   tcp:192.168.4.1:5760                                         TCP client
 */
export function parseUri(uri) {
  const s = String(uri).trim();
  const hostPort = (rest, kind) => {
    const i = rest.lastIndexOf(":");
    const port = Number(rest.slice(i + 1));
    if (i < 1 || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`bad_uri: ${s} — expected ${kind}:host:port`);
    return { host: rest.slice(0, i), port };
  };
  let m;
  if ((m = /^udpin:(.+)$/.exec(s))) return { kind: "udpin", ...hostPort(m[1], "udpin") };
  if ((m = /^(?:udp|udpout):(.+)$/.exec(s))) return { kind: "udpout", ...hostPort(m[1], "udp") };
  if ((m = /^tcp:(.+)$/.exec(s))) return { kind: "tcp", ...hostPort(m[1], "tcp") };
  const serial = s.replace(/^serial:/, "");
  if (/^(\/dev\/|COM\d+)/i.test(serial)) {
    const i = serial.lastIndexOf(":");
    const baud = i > 0 ? Number(serial.slice(i + 1)) : NaN;
    if (i > 0 && Number.isInteger(baud) && baud > 0) return { kind: "serial", path: serial.slice(0, i), baud };
    return { kind: "serial", path: serial, baud: 57600 };
  }
  throw new Error(`bad_uri: ${s} — expected a serial port (/dev/ttyUSB0:57600, COM3:57600), udpin:, udp: or tcp:`);
}
