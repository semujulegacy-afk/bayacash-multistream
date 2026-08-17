package com.bayacash.mobile.overlay

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF

/**
 * Renders [OverlayUiState] into a transparent ARGB_8888 [Bitmap] that
 * [OverlayCompositor.updateOverlayBitmap] feeds to the outgoing video.
 *
 * Deliberately plain `android.graphics.Canvas` drawing, not a capture of
 * the on-screen Compose overlay — two reasons: (1) capturing a live
 * Compose composition to a Bitmap needs either `PixelCopy` off a real
 * `Surface` or Compose UI's newer `GraphicsLayer.toImageBitmap()`, both
 * of which add real uncertainty on top of the compositing pipeline
 * that's already this build's highest-risk piece (see GlOverlayCompositor's
 * header note) — better to keep one of the two halves (the pixels, not
 * the GL attachment) on solid, ordinary Android APIs; and (2) the
 * on-stream overlay and the on-screen preview overlay don't need to be
 * pixel-identical — this renderer can be tuned for encoded-video
 * legibility (bigger text, higher contrast) independent of whatever
 * Compose renders for the creator's own preview.
 */
class OverlayBitmapRenderer(private val widthPx: Int, private val heightPx: Int) {

    private val goalBarPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.parseColor("#33FFFFFF") }
    private val goalFillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.parseColor("#22C55E") }
    private val goalTextPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.WHITE
        textSize = heightPx * 0.03f
        isFakeBoldText = true
    }
    private val alertBgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = Color.parseColor("#CC111827") }
    private val alertHeadlinePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.parseColor("#22C55E")
        textSize = heightPx * 0.035f
        isFakeBoldText = true
    }
    private val alertAmountPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        color = Color.WHITE
        textSize = heightPx * 0.05f
        isFakeBoldText = true
    }

    fun render(state: OverlayUiState): Bitmap? {
        if (state.tipAlert == null && state.goalBar == null) return null // nothing to composite this frame

        val bitmap = Bitmap.createBitmap(widthPx, heightPx, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)

        state.goalBar?.let { drawGoalBar(canvas, it) }
        state.tipAlert?.let { drawTipAlert(canvas, it) }

        return bitmap
    }

    // Bottom-of-frame goal bar — same relative position as the OBS
    // overlay's goal section (routes/overlay.js) so a creator switching
    // between mobile-native and OBS doesn't get a jarring layout change.
    private fun drawGoalBar(canvas: Canvas, goal: GoalBarUiState) {
        val margin = widthPx * 0.05f
        val barTop = heightPx * 0.88f
        val barHeight = heightPx * 0.035f
        val barRect = RectF(margin, barTop, widthPx - margin, barTop + barHeight)

        canvas.drawRoundRect(barRect, barHeight / 2, barHeight / 2, goalBarPaint)
        val fillRight = margin + (barRect.width() * goal.progressFraction)
        if (fillRight > margin) {
            canvas.drawRoundRect(RectF(margin, barTop, fillRight, barTop + barHeight), barHeight / 2, barHeight / 2, goalFillPaint)
        }
        canvas.drawText(
            "${goal.label} — ${"%.0f".format(goal.currentAmount)}/${"%.0f".format(goal.targetAmount)} ${goal.currency}",
            margin,
            barTop - heightPx * 0.012f,
            goalTextPaint,
        )
    }

    // Top-right popup, mirroring the OBS overlay's tip-alert placement.
    private fun drawTipAlert(canvas: Canvas, alert: TipAlertUiState) {
        val boxWidth = widthPx * 0.32f
        val boxHeight = heightPx * 0.12f
        val right = widthPx - widthPx * 0.04f
        val top = heightPx * 0.04f
        val rect = RectF(right - boxWidth, top, right, top + boxHeight)

        canvas.drawRoundRect(rect, 24f, 24f, alertBgPaint)
        canvas.drawText(alert.headline, rect.left + 24f, rect.top + boxHeight * 0.42f, alertHeadlinePaint)
        canvas.drawText(alert.amountLabel, rect.left + 24f, rect.top + boxHeight * 0.82f, alertAmountPaint)
    }
}
