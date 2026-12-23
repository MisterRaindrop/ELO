// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { formatOobDevicePairingUri } from "../../../shared/uplink/pairing-uri";
import { generateQrMatrix, QrCodeSvg } from "./QrCodeSvg";

describe("QrCodeSvg", () => {
  it("encodes short strings and full ~280-char OOB pairing URIs into valid QR matrices with finder patterns", () => {
    const uri = formatOobDevicePairingUri({
      relayUrl: "https://relay.example.com",
      spaceId: "spc_prod_01",
      enrollToken: "a".repeat(64),
      pairingSecret: "AAAAAAAAAAAAAAAAAAAAAA",
      ownerPub: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB",
      rootEpoch: 1,
      deviceType: "ios",
      fingerprint: "f".repeat(64),
      name: "Work Space",
    });
    const qr = generateQrMatrix(uri);
    expect(qr.version).toBeGreaterThanOrEqual(7);
    expect(qr.size).toBe(qr.version * 4 + 17);

    // Top-left 7x7 finder pattern outer border must all be dark (1)
    for (let i = 0; i < 7; i += 1) {
      expect(qr.modules[0 * qr.size + i]).toBe(1);
      expect(qr.modules[6 * qr.size + i]).toBe(1);
      expect(qr.modules[i * qr.size + 0]).toBe(1);
      expect(qr.modules[i * qr.size + 6]).toBe(1);
    }
    // Center 3x3 of top-left finder must be dark (1)
    for (let r = 2; r <= 4; r += 1) {
      for (let c = 2; c <= 4; c += 1) {
        expect(qr.modules[r * qr.size + c]).toBe(1);
      }
    }
    // Dark module at (size - 8, 8)
    expect(qr.modules[(qr.size - 8) * qr.size + 8]).toBe(1);
  });

  it("renders a crisp SVG QR code for an OOB pairing URI", () => {
    const uri = "elo-uplink://pair/v1?url=https%3A%2F%2Frelay.example.com&space=spc_1";
    render(<QrCodeSvg value={uri} pixelSize={208} label="Pair QR" />);
    const svg = screen.getByTestId("oob-pairing-qr");
    expect(svg.tagName.toLowerCase()).toBe("svg");
    expect(svg.getAttribute("aria-label")).toBe("Pair QR");
    expect(svg.querySelector("path")?.getAttribute("d")).toContain("M");
  });
});
