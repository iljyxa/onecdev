Function ПолучитьЧисло() Export
    Слово = "Кириллица";

    Result = New Structure("Nested", New Structure("Value", 42));
    Result.Nested.Value = 42;
    Value = Result.Nested.Value;
    Return Value;
EndFunction
