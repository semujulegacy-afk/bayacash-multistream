package com.bayacash.mobile.overlay

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class OverlayEventParserTest {

    @Test
    fun `parses a tip event`() {
        val json = """{"type":"tip","amount":5.5,"currency":"USD","txId":"tx1","giftId":null,"giftName":null}"""

        val event = OverlayEventParser.parse(json)

        assertTrue(event is OverlayEvent.Tip)
        event as OverlayEvent.Tip
        assertEquals(5.5, event.amount, 0.0001)
        assertEquals("USD", event.currency)
        assertEquals("tx1", event.txId)
    }

    @Test
    fun `parses a named-gift tip event`() {
        val json = """{"type":"tip","amount":10,"currency":"USD","txId":"tx2","giftId":"g1","giftName":"Phoenix"}"""

        val event = OverlayEventParser.parse(json) as OverlayEvent.Tip

        assertEquals("Phoenix", event.giftName)
        assertEquals("g1", event.giftId)
    }

    @Test
    fun `parses a goal_progress event`() {
        val json = """{"type":"goal_progress","goalId":"goal1","label":"New mic","targetAmount":200,"currentAmount":75.5,"currency":"USD","status":"active"}"""

        val event = OverlayEventParser.parse(json)

        assertTrue(event is OverlayEvent.GoalProgress)
        event as OverlayEvent.GoalProgress
        assertEquals("goal1", event.goalId)
        assertEquals(200.0, event.targetAmount, 0.0001)
        assertEquals(75.5, event.currentAmount, 0.0001)
        assertEquals("active", event.status)
    }

    @Test
    fun `parses a stream_status event`() {
        val event = OverlayEventParser.parse("""{"type":"stream_status","isLive":true}""")

        assertTrue(event is OverlayEvent.StreamStatus)
        assertTrue((event as OverlayEvent.StreamStatus).isLive)
    }

    @Test
    fun `unrecognized type maps to Unknown, never throws`() {
        val event = OverlayEventParser.parse("""{"type":"future_event_this_app_doesn't_know_about"}""")

        assertEquals(OverlayEvent.Unknown, event)
    }

    @Test
    fun `malformed JSON maps to Unknown, never throws`() {
        val event = OverlayEventParser.parse("not json at all {{{")

        assertEquals(OverlayEvent.Unknown, event)
    }
}
