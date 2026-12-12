{% if replaces %}
The host's system instructions changed. The `<system_instructions>` that follow replace every earlier `<system_instructions>`.
{% endif %}
{% if parts %}
<system_instructions part="{{ part }}" of="{{ parts }}">
{% else %}
<system_instructions>
{% endif %}
