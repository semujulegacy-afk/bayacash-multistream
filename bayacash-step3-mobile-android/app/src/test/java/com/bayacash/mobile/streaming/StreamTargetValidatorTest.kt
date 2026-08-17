package com.bayacash.mobile.streaming

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class StreamTargetValidatorTest {

    @Test
    fun `valid rtmp url and key pass`() {
        assertNull(StreamTargetValidator.validate("rtmp://a.rtmp.youtube.com/live2", "abcd-1234-efgh"))
    }

    @Test
    fun `valid rtmps url passes`() {
        assertNull(StreamTargetValidator.validate("rtmps://live.example.com/app", "key123"))
    }

    @Test
    fun `empty url is rejected`() {
        val error = StreamTargetValidator.validate("", "somekey")
        assertEquals("Enter the RTMP server URL from your platform's stream settings.", error)
    }

    @Test
    fun `url missing rtmp scheme is rejected`() {
        val error = StreamTargetValidator.validate("a.rtmp.youtube.com/live2", "somekey")
        assertEquals("Server URL should start with rtmp:// or rtmps://", error)
    }

    @Test
    fun `http scheme is rejected`() {
        val error = StreamTargetValidator.validate("https://a.rtmp.youtube.com/live2", "somekey")
        assertEquals("Server URL should start with rtmp:// or rtmps://", error)
    }

    @Test
    fun `empty stream key is rejected`() {
        val error = StreamTargetValidator.validate("rtmp://a.rtmp.youtube.com/live2", "")
        assertEquals("Enter the stream key from your platform's stream settings.", error)
    }

    @Test
    fun `stream key with a space is rejected`() {
        val error = StreamTargetValidator.validate("rtmp://a.rtmp.youtube.com/live2", "abcd 1234")
        assertEquals("Stream key shouldn't contain spaces — check for a stray paste.", error)
    }

    @Test
    fun `whitespace-only inputs are treated as empty`() {
        val error = StreamTargetValidator.validate("   ", "   ")
        assertEquals("Enter the RTMP server URL from your platform's stream settings.", error)
    }

    @Test
    fun `asIngestUrl joins server and key with exactly one slash`() {
        val target = StreamTarget("YouTube", "rtmp://a.rtmp.youtube.com/live2/", "mykey")
        assertEquals("rtmp://a.rtmp.youtube.com/live2/mykey", target.asIngestUrl())
    }

    @Test
    fun `asIngestUrl handles a url with no trailing slash`() {
        val target = StreamTarget("YouTube", "rtmp://a.rtmp.youtube.com/live2", "mykey")
        assertEquals("rtmp://a.rtmp.youtube.com/live2/mykey", target.asIngestUrl())
    }
}
