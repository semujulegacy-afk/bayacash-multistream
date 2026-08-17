import CoreGraphics
import UIKit

/// Renders `OverlayUIState` into a transparent `CGImage` that
/// `OverlayCompositor.updateOverlayImage` feeds to the outgoing video.
///
/// Deliberately plain Core Graphics drawing, not a capture of the
/// on-screen SwiftUI overlay — same two reasons Android's
/// `OverlayBitmapRenderer.kt` gives: (1) capturing a live SwiftUI view
/// tree to an image needs `ImageRenderer`/`UIGraphicsImageRenderer` off a
/// real view hierarchy, which adds real uncertainty on top of the
/// compositing pipeline that's already this build's highest-risk piece
/// (see `MetalOverlayCompositor`'s header note) — better to keep one of
/// the two halves (the pixels, not the video-pipeline attachment) on
/// solid, ordinary Core Graphics APIs; and (2) the on-stream overlay and
/// the on-screen preview overlay don't need to be pixel-identical — this
/// renderer can be tuned for encoded-video legibility (bigger text,
/// higher contrast) independent of whatever SwiftUI renders for the
/// creator's own preview.
///
/// Coordinate note: `UIGraphicsImageRenderer` gives a top-left-origin,
/// y-down coordinate space that matches how the layout math below is
/// written (`top`/`bottom` read naturally) — no manual flip needed,
/// unlike a bare `CGContext` created directly (which is bottom-left-origin).
final class OverlayImageRenderer {
    private let widthPx: Int
    private let heightPx: Int
    private let format: UIGraphicsImageRendererFormat

    init(widthPx: Int, heightPx: Int) {
        self.widthPx = widthPx
        self.heightPx = heightPx
        let format = UIGraphicsImageRendererFormat()
        format.opaque = false // transparent background — untouched pixels show the camera feed through
        format.scale = 1
        self.format = format
    }

    func render(_ state: OverlayUIState) -> CGImage? {
        guard state.tipAlert != nil || state.goalBar != nil else { return nil } // nothing to composite this frame

        let size = CGSize(width: widthPx, height: heightPx)
        let renderer = UIGraphicsImageRenderer(size: size, format: format)
        let image = renderer.image { ctx in
            let context = ctx.cgContext
            if let goalBar = state.goalBar { drawGoalBar(goalBar, in: context) }
            if let tipAlert = state.tipAlert { drawTipAlert(tipAlert, in: context) }
        }
        return image.cgImage
    }

    // Bottom-of-frame goal bar — same relative position as the OBS
    // overlay's goal section (routes/overlay.js) and Android's Step 4
    // renderer, so a creator switching between platforms doesn't get a
    // jarring layout change.
    private func drawGoalBar(_ goal: GoalBarUIState, in context: CGContext) {
        let width = CGFloat(widthPx)
        let height = CGFloat(heightPx)
        let margin = width * 0.05
        let barTop = height * 0.88
        let barHeight = height * 0.035
        let trackRect = CGRect(x: margin, y: barTop, width: width - margin * 2, height: barHeight)

        context.setFillColor(UIColor.white.withAlphaComponent(0.2).cgColor)
        context.addPath(CGPath(roundedRect: trackRect, cornerWidth: barHeight / 2, cornerHeight: barHeight / 2, transform: nil))
        context.fillPath()

        let fillWidth = trackRect.width * goal.progressFraction
        if fillWidth > 0 {
            let fillRect = CGRect(x: margin, y: barTop, width: fillWidth, height: barHeight)
            context.setFillColor(UIColor(red: 0.13, green: 0.77, blue: 0.37, alpha: 1).cgColor) // #22C55E
            context.addPath(CGPath(roundedRect: fillRect, cornerWidth: barHeight / 2, cornerHeight: barHeight / 2, transform: nil))
            context.fillPath()
        }

        let label = "\(goal.label) — \(Int(goal.currentAmount))/\(Int(goal.targetAmount)) \(goal.currency)"
        draw(label, at: CGPoint(x: margin, y: barTop - height * 0.045), fontSize: height * 0.03, color: .white, bold: true)
    }

    // Top-right popup, mirroring the OBS overlay's tip-alert placement.
    private func drawTipAlert(_ alert: TipAlertUIState, in context: CGContext) {
        let width = CGFloat(widthPx)
        let height = CGFloat(heightPx)
        let boxWidth = width * 0.32
        let boxHeight = height * 0.12
        let right = width - width * 0.04
        let top = height * 0.04
        let rect = CGRect(x: right - boxWidth, y: top, width: boxWidth, height: boxHeight)

        context.setFillColor(UIColor(red: 0.07, green: 0.09, blue: 0.15, alpha: 0.8).cgColor)
        context.addPath(CGPath(roundedRect: rect, cornerWidth: 12, cornerHeight: 12, transform: nil))
        context.fillPath()

        draw(alert.headline, at: CGPoint(x: rect.minX + 24, y: rect.minY + boxHeight * 0.20),
             fontSize: height * 0.032, color: UIColor(red: 0.13, green: 0.77, blue: 0.37, alpha: 1), bold: true)
        draw(alert.amountLabel, at: CGPoint(x: rect.minX + 24, y: rect.minY + boxHeight * 0.55),
             fontSize: height * 0.045, color: .white, bold: true)
    }

    private func draw(_ text: String, at point: CGPoint, fontSize: CGFloat, color: UIColor, bold: Bool = false) {
        let font = bold ? UIFont.boldSystemFont(ofSize: fontSize) : UIFont.systemFont(ofSize: fontSize)
        let attributed = NSAttributedString(string: text, attributes: [.font: font, .foregroundColor: color])
        attributed.draw(at: point)
    }
}
