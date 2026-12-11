Snapcompact image frames were explicitly removed. The imaged middle of this history is omitted from active context; the text below contains only the available original text edges, not the full history.
{% if artifactId %}
Recovery: local://{{ artifactId }}.log contains the original compaction entries, archive source, and image frame bytes (JSON). Read recovery only when needed; do not assume omitted history remains in context.
{% endif %}
{% if edges %}
{{ edges }}
{% else %}
No original text edges were available.
{% endif %}
