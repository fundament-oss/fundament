@a11y
Feature: Accessibility
  As a user who relies on a keyboard, a screen reader or a magnifier
  I want the console to meet WCAG 2.2 level AA
  So that I can use it like anyone else

  # axe-core checks what each page shows against its WCAG 2.2 A and AA rules,
  # in the light and in the dark theme (support/accessibility.ts). An element
  # that is known to break a rule is listed under its scenario with what is
  # wrong: the report shows it, any other violation fails the scenario, and so
  # does a listed one that is gone. A check axe-core cannot decide is in the
  # report as well, for a look by hand. The node pool form is checked in
  # node-pool-quota.feature, which brings the cluster it needs.

  Scenario: The login page
    Given I am on the login page
    Then the page meets WCAG 2.2 AA

  Scenario: The login page after a failed sign-in
    Given I am on the login page
    When I enter email "alice@acme-corp.com"
    And I enter password "wrongpassword"
    And I click the sign in button
    Then I should see an error message
    And the page meets WCAG 2.2 AA

  Scenario: The login form with a validation error
    Given I am on the login page
    When I enter password "somepassword"
    And I click the sign in button
    Then I should see a validation error containing "Email address is required"
    And the page meets WCAG 2.2 AA

  Scenario: The clusters of the organization
    Given I am logged in as "alice@acme-corp.com" with password "password"
    When I navigate to the dashboard
    Then I should see the dashboard content
    And the page meets WCAG 2.2 AA

  Scenario: The general page of the organization
    Given I am logged in as "alice@acme-corp.com" with password "password"
    When I navigate to a page that loads organization data
    Then the organization data should load successfully
    And the page meets WCAG 2.2 AA
