package crablet

import "time"

// Quick makes a client wait less, for the tests.
func Quick(c *Client, silence time.Duration) {
	c.api.retryDelay = time.Millisecond
	c.api.pollInterval = time.Millisecond
	c.api.stopTimeout = time.Second
	if silence > 0 {
		c.api.silence = silence
	}
}
