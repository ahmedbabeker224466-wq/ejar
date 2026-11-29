// Linked selects (unit and contract forms): show only the options of the
// chosen landlord (buildings, or vacant units), and take the city from the
// chosen option. The server checks both again.
(function () {
  'use strict';
  document.addEventListener('DOMContentLoaded', function () {
    var landlord = document.querySelector('[data-landlord-select]');
    var building = document.querySelector('[data-building-select]');
    var city = document.querySelector('[data-city-select]');
    if (!landlord || !building) return;

    function filterBuildings() {
      Array.prototype.forEach.call(building.options, function (option) {
        if (!option.value || option.hasAttribute('data-keep')) return;
        var mine = option.getAttribute('data-landlord') === landlord.value;
        option.hidden = !mine;
        option.disabled = !mine;
        if (!mine && option.selected) building.value = '';
      });
    }

    function takeCity() {
      var chosen = building.options[building.selectedIndex];
      if (city && chosen && chosen.value) city.value = chosen.getAttribute('data-city') || city.value;
    }

    // Contract form: "new unit" shows its two fields.
    var newBox = document.querySelector('[data-new-unit-box]');
    function toggleNew() {
      if (!newBox) return;
      var on = building.value === 'new';
      newBox.hidden = !on;
      newBox.querySelectorAll('input, select').forEach(function (el) { el.disabled = !on; });
    }

    landlord.addEventListener('change', filterBuildings);
    building.addEventListener('change', takeCity);
    building.addEventListener('change', toggleNew);
    filterBuildings();
    toggleNew();
  });
})();
