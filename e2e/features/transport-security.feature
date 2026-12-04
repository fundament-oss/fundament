Feature: Transport security
  As an operator of Fundament
  I want the Gateway to negotiate post-quantum key exchange
  So that recorded sessions cannot be decrypted later

  FUN-25 requires TLS 1.3 with X25519MLKEM768, and does not allow TLS 1.2 or
  the 256-bit curves X25519 and P-256 on their own.

  @api @security
  Scenario: The gateway negotiates post-quantum key exchange
    When I open a TLS session with the console
    Then the TLS session should use "TLSv1.3"
    And the key exchange group should be "X25519MLKEM768"

  @api @security @negative
  Scenario Outline: The gateway refuses a client that only offers <group>
    When I open a TLS session with the console offering only "<group>"
    Then the TLS handshake should fail

    Examples:
      | group      |
      | X25519     |
      | prime256v1 |

  @api @security @negative
  Scenario: The gateway refuses TLS 1.2
    When I open a TLS session with the console with at most "TLSv1.2"
    Then the TLS handshake should fail
