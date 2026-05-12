Feature: News article navigation on Times of India
  As a news reader
  I want to be able to navigate to an article from the Times of India homepage
  So that I can read the news I am interested in

  Scenario: User navigates from interstitial to a news article
    Given the user is on the "/defaultinterstitial.cms?b=/" page
    When the user clicks the link labeled "click here to go to"
    And the user clicks the link with name "When India imports goods ("
    Then the page heading should contain "PM Modi wants Indians to cut gold buying: How much forex can be saved?"
